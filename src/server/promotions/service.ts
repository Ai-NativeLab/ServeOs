import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { products, categories, productVariants, productBundleComponents } from "@/server/catalog/schema";
import { branches } from "@/server/branches/schema";
import { isUuid } from "@/lib/uuid";
import {
  COUPON_CODE_PATTERN, NEW_COUPON_CODE_PATTERN, PROMOTION_CHANNELS, PROMOTION_TYPES, isValidTime, normalizeCouponCode, ruleUnavailability,
  type PromotionChannel, type PromotionRule, type PromotionType, type QuantityTier, type WeeklyWindow,
} from "@/lib/promotion-rules";
import { couponRejectionFor } from "@/lib/promotions";
import { promotions, orderPromotions, orderItemPromotions, type NewPromotion, type Promotion, type StoredQuantityTier } from "./schema";
import { couponCodeHash } from "./coupon-hash";
import { DuplicateCouponCodeError, PromotionNotFoundError, PromotionValidationError, type CouponRejection } from "./errors";

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

/** What the dashboard sends. Amounts may arrive as strings (form fields) or numbers. */
export type PromotionInput = {
  nameEn: string;
  nameAr?: string;
  /** Empty or null = an automatic offer. */
  code?: string | null;
  type: PromotionType;
  value?: string | number | null;
  buyQuantity?: number | null;
  getQuantity?: number | null;
  productIds?: string[];
  categoryIds?: string[];
  getProductIds?: string[];
  getCategoryIds?: string[];
  branchIds?: string[];
  channels?: PromotionChannel[];
  minSubtotal?: string | number | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  schedule?: WeeklyWindow[] | null;
  usageLimit?: number | null;
  perCustomerLimit?: number | null;
  status?: "active" | "paused";
  /** Coupons only: a cashier may apply it at the till without a manager. */
  cashierMayApply?: boolean;
  /** `quantity_tiers` only (conversion spec §2). */
  tiers?: { minQuantity: number; kind: "percent" | "unit_price"; value: string | number }[] | null;
};

const MAX_TIERS = 5;

/** A quantity offer's ladder, validated and normalised (conversion spec §2). */
function normalizeTiers(raw: PromotionInput["tiers"]): StoredQuantityTier[] {
  const list = raw ?? [];
  if (list.length === 0 || list.length > MAX_TIERS) throw new PromotionValidationError(`a quantity offer needs 1–${MAX_TIERS} tiers`);
  const kind = list[0].kind;
  if (kind !== "percent" && kind !== "unit_price") throw new PromotionValidationError("unknown tier kind");
  const tiers = list.map((t) => {
    if (t.kind !== kind) throw new PromotionValidationError("every tier of one offer must be the same kind");
    if (!Number.isInteger(t.minQuantity) || t.minQuantity < 2) throw new PromotionValidationError("a tier starts at a quantity of 2 or more");
    const value = amountOrNull(t.value, kind === "percent" ? "tier percentage" : "tier price", { positive: kind === "percent" });
    if (value === null) throw new PromotionValidationError("every tier needs a value");
    if (kind === "percent" && Number(value) > 100) throw new PromotionValidationError("a tier percentage must be between 0 and 100");
    return { minQuantity: t.minQuantity, kind, value };
  });
  for (let i = 1; i < tiers.length; i++) {
    if (tiers[i].minQuantity <= tiers[i - 1].minQuantity) throw new PromotionValidationError("tier quantities must increase");
    const better = kind === "percent" ? Number(tiers[i].value) > Number(tiers[i - 1].value) : Number(tiers[i].value) < Number(tiers[i - 1].value);
    if (!better) throw new PromotionValidationError("each tier must be a better deal than the one before");
  }
  return tiers;
}

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

/** A non-negative 2dp amount as a numeric string, or null for blank. */
function amountOrNull(raw: string | number | null | undefined, field: string, { positive }: { positive: boolean }): string | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0 || (positive && n === 0)) throw new PromotionValidationError(`${field} must be ${positive ? "greater than 0" : "0 or more"}`);
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
    throw new PromotionValidationError(`${field} can have at most 2 decimals`);
  }
  return (Math.round(n * 100) / 100).toFixed(2);
}

function positiveIntOrNull(raw: number | null | undefined, field: string): number | null {
  if (raw === null || raw === undefined) return null;
  if (!Number.isInteger(raw) || raw < 1) throw new PromotionValidationError(`${field} must be a whole number of 1 or more`);
  return raw;
}

function uuidList(raw: string[] | undefined, field: string): string[] {
  const list = [...new Set(raw ?? [])];
  if (!list.every(isUuid)) throw new PromotionValidationError(`${field} contains an invalid id`);
  return list;
}

/**
 * Turns dashboard input into the row to store, or throws a
 * PromotionValidationError naming the first problem. Pure — the ids are
 * checked against the tenant's catalog separately (`assertIdsBelong`).
 */
export function normalizePromotionInput(input: PromotionInput): Omit<NewPromotion, "tenantId"> {
  const nameEn = input.nameEn?.trim() ?? "";
  if (!nameEn || nameEn.length > 120) throw new PromotionValidationError("name is required (120 characters at most)");
  const nameAr = (input.nameAr ?? "").trim().slice(0, 120);
  if (!PROMOTION_TYPES.includes(input.type)) throw new PromotionValidationError("unknown type");

  const code = input.code && input.code.trim() ? normalizeCouponCode(input.code) : null;
  if (code !== null && !COUPON_CODE_PATTERN.test(code)) {
    throw new PromotionValidationError("code must be 3–32 letters, digits, - or _");
  }

  let value: string | null = null;
  let buyQuantity: number | null = null;
  let getQuantity: number | null = null;
  if (input.type === "percentage") {
    value = amountOrNull(input.value, "percentage", { positive: true });
    if (value === null || Number(value) > 100) throw new PromotionValidationError("percentage must be between 0 and 100");
  } else if (input.type === "fixed") {
    value = amountOrNull(input.value, "amount", { positive: true });
    if (value === null) throw new PromotionValidationError("amount is required");
  } else if (input.type === "buy_x_get_y") {
    buyQuantity = positiveIntOrNull(input.buyQuantity, "buy quantity");
    getQuantity = positiveIntOrNull(input.getQuantity, "get quantity");
    if (buyQuantity === null || getQuantity === null) throw new PromotionValidationError("buy and get quantities are required");
    value = amountOrNull(input.value ?? 100, "reward percentage", { positive: true });
    if (value === null || Number(value) > 100) throw new PromotionValidationError("reward percentage must be between 0 and 100");
  }
  let tiers: StoredQuantityTier[] | null = null;
  if (input.type === "quantity_tiers") {
    // Automatic and product-scoped only (conversion spec §2).
    if (code !== null) throw new PromotionValidationError("a quantity offer is automatic: it cannot have a code");
    if ((input.productIds ?? []).length === 0) throw new PromotionValidationError("a quantity offer needs at least one product");
    if ((input.categoryIds ?? []).length > 0) throw new PromotionValidationError("a quantity offer is set per product, not per category");
    tiers = normalizeTiers(input.tiers);
  }

  const channels = [...new Set(input.channels ?? [...PROMOTION_CHANNELS])];
  if (channels.length === 0 || !channels.every((c) => PROMOTION_CHANNELS.includes(c))) {
    throw new PromotionValidationError("choose at least one channel");
  }

  const startsAt = input.startsAt ?? null;
  const endsAt = input.endsAt ?? null;
  if (startsAt && Number.isNaN(startsAt.getTime())) throw new PromotionValidationError("start date is invalid");
  if (endsAt && Number.isNaN(endsAt.getTime())) throw new PromotionValidationError("end date is invalid");
  if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) throw new PromotionValidationError("end must be after start");

  let schedule: WeeklyWindow[] | null = null;
  if (input.schedule && input.schedule.length > 0) {
    schedule = input.schedule.map((w) => {
      const days = [...new Set(w.days)].sort();
      if (days.length === 0 || !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
        throw new PromotionValidationError("each time window needs at least one day");
      }
      if (!isValidTime(w.start) || !isValidTime(w.end) || w.start === w.end) {
        throw new PromotionValidationError("each time window needs a start and a different end (HH:MM)");
      }
      return { days, start: w.start, end: w.end };
    });
  }

  const perCustomerLimit = positiveIntOrNull(input.perCustomerLimit, "per-customer limit");
  // Coupon-only: an automatic offer is shown to every shopper before anyone
  // knows who they are, so a per-customer cap on one could only ever surface
  // as a refused order with a discount the shopper was already shown.
  if (perCustomerLimit !== null && code === null) {
    throw new PromotionValidationError("a per-customer limit needs a coupon code");
  }

  return {
    nameEn, nameAr, code, type: input.type, value, buyQuantity, getQuantity,
    productIds: uuidList(input.productIds, "products"),
    categoryIds: uuidList(input.categoryIds, "categories"),
    getProductIds: input.type === "buy_x_get_y" ? uuidList(input.getProductIds, "reward products") : [],
    getCategoryIds: input.type === "buy_x_get_y" ? uuidList(input.getCategoryIds, "reward categories") : [],
    branchIds: uuidList(input.branchIds, "branches"),
    channels,
    minSubtotal: amountOrNull(input.minSubtotal, "minimum order", { positive: false }),
    startsAt, endsAt, schedule,
    usageLimit: positiveIntOrNull(input.usageLimit, "usage limit"),
    perCustomerLimit,
    status: input.status === "paused" ? "paused" : "active",
    // Meaningless for an automatic offer (nobody applies it), so never stored on one.
    cashierMayApply: code !== null && input.cashierMayApply === true,
    tiers,
  };
}

/**
 * The checks a quantity offer needs from the catalog and from the other
 * offers (conversion spec §2): a unit-price ladder is for ONE plain product
 * priced above every tier; and a product belongs to at most one live
 * quantity offer.
 */
async function assertQuantityOffer(tx: Tx, tenantId: string, row: Pick<NewPromotion, "type" | "tiers" | "productIds" | "status">, exceptId?: string): Promise<void> {
  if (row.type !== "quantity_tiers") return;
  const productIds = row.productIds ?? [];
  if (row.tiers?.[0]?.kind === "unit_price") {
    if (productIds.length !== 1) throw new PromotionValidationError("a unit-price offer is for exactly one product");
    const [product] = await tx.select().from(products).where(eq(products.id, productIds[0])).limit(1);
    if (!product) throw new PromotionValidationError("a selected product does not exist");
    if (product.unitOfMeasure) throw new PromotionValidationError("a product sold by measure takes a percentage offer, not a unit price");
    const [variant] = await tx.select({ id: productVariants.id }).from(productVariants)
      .where(and(eq(productVariants.productId, product.id), eq(productVariants.isActive, true))).limit(1);
    if (variant) throw new PromotionValidationError("a product with variants takes a percentage offer, not a unit price");
    if (row.tiers.some((t) => Number(t.value) >= Number(product.basePrice))) {
      throw new PromotionValidationError("every tier price must be below the product's price");
    }
  }
  if (row.status === "paused") return;
  // Serialise the check-then-write per tenant: two offers for one product
  // saved at the same moment would otherwise each see "none live" (review #237).
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`promotions:quantity_offers:${tenantId}`}, 0))`);
  const live = await tx.select({ id: promotions.id, productIds: promotions.productIds }).from(promotions)
    .where(and(eq(promotions.type, "quantity_tiers"), eq(promotions.status, "active"), isNull(promotions.deletedAt),
      ...(exceptId ? [ne(promotions.id, exceptId)] : [])));
  if (live.some((p) => p.productIds.some((id) => productIds.includes(id)))) {
    throw new PromotionValidationError("a product can be in only one live quantity offer");
  }
}

/**
 * A bundle line takes only whole-cart offers (conversion spec §1): an offer
 * scoped to a bundle product — by product, buy X get Y or quantity tiers —
 * would be saved and then never apply, so it is refused (review #237).
 */
async function assertNoBundleTarget(tx: Tx, row: Pick<NewPromotion, "productIds" | "getProductIds">): Promise<void> {
  const ids = [...new Set([...(row.productIds ?? []), ...(row.getProductIds ?? [])])];
  if (ids.length === 0) return;
  const [bundle] = await tx.select({ id: productBundleComponents.bundleProductId }).from(productBundleComponents)
    .where(inArray(productBundleComponents.bundleProductId, ids)).limit(1);
  if (bundle) throw new PromotionValidationError("a bundle takes only whole-cart offers: remove the bundle from the products");
}

/** Every referenced id must exist in THIS tenant (RLS scopes the lookups). */
async function assertIdsBelong(tx: Tx, row: Omit<NewPromotion, "tenantId">): Promise<void> {
  const productIds = [...(row.productIds ?? []), ...(row.getProductIds ?? [])];
  const categoryIds = [...(row.categoryIds ?? []), ...(row.getCategoryIds ?? [])];
  const branchIds = row.branchIds ?? [];
  const count = async (ids: string[], table: typeof products | typeof categories | typeof branches) => {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return true;
    const found = await tx.select({ id: table.id }).from(table).where(inArray(table.id, unique));
    return found.length === unique.length;
  };
  if (!(await count(productIds, products))) throw new PromotionValidationError("a selected product does not exist");
  if (!(await count(categoryIds, categories))) throw new PromotionValidationError("a selected category does not exist");
  if (!(await count(branchIds, branches))) throw new PromotionValidationError("a selected branch does not exist");
}

/** A code being issued — on create, or changed on edit — needs 6 characters
 *  (review #6). A code that is merely kept passes as it is. */
function assertNewCodeLength(code: string | null | undefined, previous: string | null = null): void {
  if (!code || code === previous) return;
  if (!NEW_COUPON_CODE_PATTERN.test(code)) throw new PromotionValidationError("a new code must be 6–32 letters, digits, - or _");
}

async function assertCodeFree(tx: Tx, code: string | null, exceptId?: string): Promise<void> {
  if (!code) return;
  const [taken] = await tx.select({ id: promotions.id }).from(promotions)
    .where(and(eq(promotions.code, code), isNull(promotions.deletedAt))).limit(1);
  if (taken && taken.id !== exceptId) throw new DuplicateCouponCodeError(code);
}

/** Postgres unique violation on the live-code index: the precheck lost a race. */
function isCodeConflict(e: unknown): boolean {
  const err = e as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const c = err?.cause ?? err;
  return c?.code === "23505" && c?.constraint === "promotions_tenant_code_live";
}

export async function listPromotions(tenantId: string): Promise<Promotion[]> {
  return withTenant(tenantId, (tx) =>
    tx.select().from(promotions).where(isNull(promotions.deletedAt)).orderBy(asc(promotions.createdAt)),
  );
}

export async function getPromotion(tenantId: string, id: string): Promise<Promotion> {
  if (!isUuid(id)) throw new PromotionNotFoundError();
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(promotions).where(and(eq(promotions.id, id), isNull(promotions.deletedAt))).limit(1),
  );
  if (!row) throw new PromotionNotFoundError();
  return row;
}

export async function createPromotion(tenantId: string, input: PromotionInput, audit?: AuditActorInput): Promise<Promotion> {
  const values = normalizePromotionInput(input);
  assertNewCodeLength(values.code);
  try {
    return await withTenant(tenantId, async (tx) => {
      await assertIdsBelong(tx, values);
      await assertCodeFree(tx, values.code ?? null);
      await assertNoBundleTarget(tx, values);
      await assertQuantityOffer(tx, tenantId, values);
      const [row] = await tx.insert(promotions).values({ ...values, tenantId }).returning();
      await recordAuditEvent(auditCtx(tenantId, audit), {
        action: "promotion.created", entityType: "promotion", entityId: row.id,
        summary: `Promotion "${row.nameEn}" created${row.code ? ` (code ${row.code})` : ""}`,
        metadata: { type: row.type, code: row.code, value: row.value, roleKey: audit?.roleKey ?? null },
        actorType: audit?.actorType,
      }, tx);
      return row;
    });
  } catch (e) {
    if (isCodeConflict(e)) throw new DuplicateCouponCodeError(values.code ?? "");
    throw e;
  }
}

export async function updatePromotion(tenantId: string, id: string, input: PromotionInput, audit?: AuditActorInput): Promise<Promotion> {
  if (!isUuid(id)) throw new PromotionNotFoundError();
  const values = normalizePromotionInput(input);
  try {
    return await withTenant(tenantId, async (tx) => {
      const [before] = await tx.select().from(promotions).where(and(eq(promotions.id, id), isNull(promotions.deletedAt))).limit(1);
      if (!before) throw new PromotionNotFoundError();
      assertNewCodeLength(values.code, before.code);
      await assertIdsBelong(tx, values);
      await assertCodeFree(tx, values.code ?? null, id);
      await assertNoBundleTarget(tx, values);
      await assertQuantityOffer(tx, tenantId, values, id);
      // usageCount is never written from input — only placement moves it.
      const [row] = await tx.update(promotions).set({ ...values, updatedAt: new Date() })
        .where(eq(promotions.id, id)).returning();
      await recordAuditEvent(auditCtx(tenantId, audit), {
        action: "promotion.updated", entityType: "promotion", entityId: id,
        summary: `Promotion "${row.nameEn}" updated`,
        metadata: {
          before: { type: before.type, code: before.code, value: before.value, status: before.status, usageLimit: before.usageLimit },
          after: { type: row.type, code: row.code, value: row.value, status: row.status, usageLimit: row.usageLimit },
          roleKey: audit?.roleKey ?? null,
        },
        actorType: audit?.actorType,
      }, tx);
      return row;
    });
  } catch (e) {
    if (isCodeConflict(e)) throw new DuplicateCouponCodeError(values.code ?? "");
    throw e;
  }
}

export async function setPromotionStatus(
  tenantId: string, id: string, status: "active" | "paused", audit?: AuditActorInput,
): Promise<Promotion> {
  if (!isUuid(id)) throw new PromotionNotFoundError();
  return withTenant(tenantId, async (tx) => {
    if (status === "active") {
      const [current] = await tx.select().from(promotions).where(and(eq(promotions.id, id), isNull(promotions.deletedAt))).limit(1);
      if (current) await assertQuantityOffer(tx, tenantId, { ...current, status }, id);
    }
    const [row] = await tx.update(promotions).set({ status, updatedAt: new Date() })
      .where(and(eq(promotions.id, id), isNull(promotions.deletedAt))).returning();
    if (!row) throw new PromotionNotFoundError();
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: status === "paused" ? "promotion.paused" : "promotion.resumed", entityType: "promotion", entityId: id,
      summary: `Promotion "${row.nameEn}" ${status === "paused" ? "paused" : "resumed"}`,
      metadata: { roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
    return row;
  });
}

/** Soft delete: past orders and reports keep their reference, and the code
 *  becomes free to issue again. */
export async function deletePromotion(tenantId: string, id: string, audit?: AuditActorInput): Promise<void> {
  if (!isUuid(id)) throw new PromotionNotFoundError();
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(promotions).set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(promotions.id, id), isNull(promotions.deletedAt))).returning();
    if (!row) throw new PromotionNotFoundError();
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "promotion.deleted", entityType: "promotion", entityId: id,
      summary: `Promotion "${row.nameEn}" deleted`,
      metadata: { code: row.code, usageCount: row.usageCount, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
  });
}

export type RuleFilter = {
  channel?: PromotionChannel;
  branchId?: string;
  /** Coupons are left out unless asked for: the storefront is served
   *  automatic offers only, and learns a coupon by its code. */
  includeCoupons?: boolean;
  /** One coupon by (normalised) code, in addition to the automatic offers. */
  couponCode?: string;
};

/** A stored ladder as evaluators see it: a unit price becomes the amount off
 *  each unit against the product's base price now (conversion spec §2). */
function resolveTiers(p: Promotion, basePrices: Map<string, string>): QuantityTier[] | null {
  if (p.type !== "quantity_tiers" || !p.tiers) return null;
  return p.tiers.map((t) => {
    if (t.kind === "percent") return { minQuantity: t.minQuantity, kind: "percent", value: t.value };
    const base = Number(basePrices.get(p.productIds[0] ?? "") ?? t.value);
    return { minQuantity: t.minQuantity, kind: "amount_off", value: (Math.max(0, Math.round(base * 100) - Math.round(Number(t.value) * 100)) / 100).toFixed(2) };
  });
}

function toRule(p: Promotion, productsByCategory: Map<string, string[]>, basePrices: Map<string, string>): PromotionRule {
  const expand = (productIds: string[], categoryIds: string[]): string[] | null => {
    if (productIds.length === 0 && categoryIds.length === 0) return null;
    return [...new Set([...productIds, ...categoryIds.flatMap((c) => productsByCategory.get(c) ?? [])])];
  };
  return {
    id: p.id, nameEn: p.nameEn, nameAr: p.nameAr, code: p.code, type: p.type, value: p.value,
    buyQuantity: p.buyQuantity, getQuantity: p.getQuantity,
    productIds: expand(p.productIds, p.categoryIds),
    getProductIds: expand(p.getProductIds, p.getCategoryIds),
    branchIds: p.branchIds.length > 0 ? p.branchIds : null,
    channels: p.channels,
    minSubtotal: p.minSubtotal,
    startsAt: p.startsAt ? p.startsAt.toISOString() : null,
    endsAt: p.endsAt ? p.endsAt.toISOString() : null,
    schedule: p.schedule && p.schedule.length > 0 ? p.schedule : null,
    status: p.status,
    usageLimit: p.usageLimit, usageCount: p.usageCount, perCustomerLimit: p.perCustomerLimit,
    cashierMayApply: p.cashierMayApply,
    ...(p.type === "quantity_tiers" ? { tiers: resolveTiers(p, basePrices) } : {}),
  };
}

/**
 * The rules every evaluator receives (spec §1): non-deleted promotions,
 * optionally narrowed to a channel and branch, with category scope expanded
 * into product ids. Paused and out-of-window rules are KEPT — the evaluator
 * decides, so a coupon can be refused with the right reason. Runs on the
 * caller's transaction, so `placeOrder` never takes a second connection.
 */
export async function loadPromotionRulesTx(tx: Tx, filter: RuleFilter = {}): Promise<PromotionRule[]> {
  const rows = await tx.select().from(promotions).where(isNull(promotions.deletedAt)).orderBy(asc(promotions.id));
  const code = filter.couponCode ? normalizeCouponCode(filter.couponCode) : null;
  const wanted = rows.filter((p) => {
    if (p.code !== null && !filter.includeCoupons && p.code !== code) return false;
    if (filter.channel && !p.channels.includes(filter.channel)) return p.code !== null && p.code === code;
    if (filter.branchId && p.branchIds.length > 0 && !p.branchIds.includes(filter.branchId)) return p.code !== null && p.code === code;
    return true;
  });
  return expandRules(tx, wanted);
}

/** Category scope resolved into product ids (spec §1). */
async function expandRules(tx: Tx, rows: Promotion[]): Promise<PromotionRule[]> {
  const categoryIds = [...new Set(rows.flatMap((p) => [...p.categoryIds, ...p.getCategoryIds]))];
  const productsByCategory = new Map<string, string[]>();
  if (categoryIds.length > 0) {
    const rowsByCat = await tx.select({ id: products.id, categoryId: products.categoryId }).from(products)
      .where(inArray(products.categoryId, categoryIds));
    for (const r of rowsByCat) productsByCategory.set(r.categoryId, [...(productsByCategory.get(r.categoryId) ?? []), r.id]);
  }
  const unitPriced = [...new Set(rows.filter((p) => p.type === "quantity_tiers" && p.tiers?.[0]?.kind === "unit_price").flatMap((p) => p.productIds))];
  const basePrices = new Map<string, string>();
  if (unitPriced.length > 0) {
    const priced = await tx.select({ id: products.id, basePrice: products.basePrice }).from(products).where(inArray(products.id, unitPriced));
    for (const r of priced) basePrices.set(r.id, r.basePrice);
  }
  return rows.map((p) => toRule(p, productsByCategory, basePrices));
}

/**
 * The promotions a replayed till sale claims, by id, AS THEY ARE NOW — deleted
 * ones included (a promotion deleted since the sale existed when it was rung:
 * it is treated as ended, not as missing, review #7). Ids that are not UUIDs
 * or name nothing are simply absent from the result.
 */
export async function loadClaimedRulesTx(tx: Tx, ids: string[]): Promise<PromotionRule[]> {
  const wanted = [...new Set(ids.filter(isUuid))];
  if (wanted.length === 0) return [];
  const rows = await tx.select().from(promotions).where(inArray(promotions.id, wanted)).orderBy(asc(promotions.id));
  return expandRules(tx, rows);
}

/**
 * A claimed rule as the till applied it (review #3): WHETHER it applied is
 * the till's call — it may have been offline, judging dates, schedule and
 * limits from its cache, and the customer has paid — so those are lifted.
 * HOW MUCH it takes is the server's: type, value, scope and minimum stand.
 */
export function asRungAtTill(rule: PromotionRule, channel: PromotionChannel): PromotionRule {
  return {
    ...rule, status: "active", startsAt: null, endsAt: null, schedule: null,
    channels: [channel], branchIds: null, usageLimit: null,
  };
}

/**
 * Whether applying this coupon at the till needs `pos:discount` (review #3):
 * yes, unless the merchant marked it "cashier may apply". A code or id that
 * names no coupon needs nothing — it will not discount anything either.
 * By id for a replayed sale (deleted ones included: it existed when rung),
 * by code for a live one.
 */
export async function couponNeedsManager(tenantId: string, ref: { promotionId?: string; code?: string }): Promise<boolean> {
  const code = ref.code ? normalizeCouponCode(ref.code) : null;
  if (!isUuid(ref.promotionId) && !code) return false;
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select({ code: promotions.code, cashierMayApply: promotions.cashierMayApply }).from(promotions)
      .where(isUuid(ref.promotionId)
        ? eq(promotions.id, ref.promotionId)
        : and(eq(promotions.code, code!), isNull(promotions.deletedAt)))
      .limit(1),
  );
  return row !== undefined && row.code !== null && !row.cashierMayApply;
}

export async function loadPromotionRules(tenantId: string, filter: RuleFilter = {}): Promise<PromotionRule[]> {
  return withTenant(tenantId, (tx) => loadPromotionRulesTx(tx, filter));
}

/** A POS coupon as the till caches it: everything but the code, which is
 *  replaced by its hash (review #3). */
export type TillCoupon = Omit<PromotionRule, "code"> & { codeHash: string };

/**
 * The promotions sent to a till with its catalog (spec §9): the automatic
 * offers and the coupons live for the POS at this branch, with use counts as
 * of now. Coupons travel by hash — the till matches what the cashier types —
 * so a till's cache is not a list of codes. Both lists are already narrowed to
 * the branch, so `branchIds` is dropped (the till evaluates without its own
 * branch id).
 */
export async function tillPromotions(tenantId: string, branchId: string): Promise<{ promotions: PromotionRule[]; coupons: TillCoupon[] }> {
  const rules = await loadPromotionRules(tenantId, { channel: "pos", branchId, includeCoupons: true });
  return {
    promotions: rules.filter((r) => r.code === null).map((r) => ({ ...r, branchIds: null })),
    coupons: rules.flatMap((r) => {
      if (r.code === null) return [];
      const { code, ...rest } = r;
      return [{ ...rest, branchIds: null, codeHash: couponCodeHash(tenantId, code) }];
    }),
  };
}

export type CouponLookup = { ok: true; rule: PromotionRule } | { ok: false; reason: CouponRejection };

/**
 * The storefront's "Apply" button: finds the code and says whether it is
 * live for this channel, branch and moment. The cart-dependent checks
 * (minimum, scope) are the evaluator's, run in the browser with the returned
 * rule and again at placement. Paused and unknown codes read the same —
 * `invalid` — so a paused code does not advertise that it exists.
 */
export async function lookupCoupon(
  tenantId: string, rawCode: string,
  ctx: { channel: PromotionChannel; branchId: string; now?: Date; timeZone: string },
): Promise<CouponLookup> {
  const code = normalizeCouponCode(rawCode ?? "");
  if (!COUPON_CODE_PATTERN.test(code)) return { ok: false, reason: "invalid" };
  const rules = await loadPromotionRules(tenantId, { couponCode: code });
  const rule = rules.find((r) => r.code === code);
  if (!rule) return { ok: false, reason: "invalid" };
  return couponAvailability(rule, { ...ctx, now: ctx.now ?? new Date() });
}

/** Maps a rule's unavailability onto the shopper-facing reasons (spec §11). */
export function couponAvailability(
  rule: PromotionRule, ctx: { channel: PromotionChannel; branchId: string; now: Date; timeZone: string },
): CouponLookup {
  const why = ruleUnavailability(rule, ctx);
  return why === null ? { ok: true, rule } : { ok: false, reason: couponRejectionFor(why) };
}

export type OrderPromotionView = {
  id: string; promotionId: string | null; code: string | null; nameEn: string; nameAr: string; type: PromotionType;
  lineDiscount: string; deliveryDiscount: string; overLimit: boolean;
  /** The amount this promotion took off each order item, by order item id. */
  lines: { orderItemId: string; amount: string }[];
};

/** Which promotions and codes applied to an order, with the amount per line
 *  (spec §7) — for the dashboard order page. */
export async function getOrderPromotions(tenantId: string, orderId: string): Promise<OrderPromotionView[]> {
  if (!isUuid(orderId)) return [];
  return withTenant(tenantId, async (tx) => {
    const promos = await tx.select().from(orderPromotions).where(eq(orderPromotions.orderId, orderId)).orderBy(asc(orderPromotions.createdAt));
    if (promos.length === 0) return [];
    const lines = await tx.select().from(orderItemPromotions).where(eq(orderItemPromotions.orderId, orderId));
    return promos.map((p) => ({
      id: p.id, promotionId: p.promotionId, code: p.code, nameEn: p.nameEn, nameAr: p.nameAr, type: p.type,
      lineDiscount: p.lineDiscount, deliveryDiscount: p.deliveryDiscount, overLimit: p.overLimit,
      lines: lines.filter((l) => l.orderPromotionId === p.id).map((l) => ({ orderItemId: l.orderItemId, amount: l.amount })),
    }));
  });
}
