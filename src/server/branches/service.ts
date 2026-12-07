import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { getTenantById } from "@/server/tenancy";
import { defaultGovernoratesFor } from "@/server/checkout-config/default-areas";
import { withTenant } from "@/db/with-tenant";
import { checkQuota } from "@/server/entitlements/service";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { branches, deliveryAreas, deliveryGovernorates, type Branch, type NewBranch, type DeliveryArea, type DeliveryGovernorate, type OpeningHours } from "./schema";
import { BranchNotFoundError, DeliveryAreaInputError } from "./errors";

export type CreateBranchInput = Pick<NewBranch, "name" | "address" | "phone" | "sortOrder">;
export type UpdateBranchInput = Partial<CreateBranchInput>;

function auditCtx(tenantId: string, branchId: string | null, audit?: AuditActorInput) {
  return { tenantId, branchId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}
function auditMeta(audit: AuditActorInput | undefined, extra: Record<string, unknown> = {}) {
  return { roleKey: audit?.roleKey ?? null, ...extra };
}

export async function listBranches(tenantId: string): Promise<Branch[]> {
  // The tenant_id predicate is deliberate belt-and-braces. RLS already scopes
  // this — but RLS is bypassed by a superuser, and the maintenance scripts
  // connect as one. Without the predicate this returned ANOTHER tenant's
  // branch during seeding, whose id then failed every ownership-checked write
  // downstream ("Branch not found"). Scope in the query; let RLS be the
  // backstop, not the only guard.
  return withTenant(tenantId, (tx) =>
    tx.select().from(branches)
      .where(and(eq(branches.tenantId, tenantId), eq(branches.isActive, true)))
      .orderBy(branches.sortOrder),
  );
}

export async function getBranch(tenantId: string, branchId: string): Promise<Branch> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(branches).where(eq(branches.id, branchId)).limit(1),
  );
  if (!row) throw new BranchNotFoundError();
  return row;
}

export async function createBranch(tenantId: string, input: CreateBranchInput, audit?: AuditActorInput): Promise<Branch> {
  // Counts THIS tenant's branches. Explicitly, because a quota that silently
  // counts the whole table is a denial of service for everyone: run under a
  // connection whose role bypasses RLS, this counted every branch in the
  // database and refused to create the first branch of a new tenant
  // ("Quota exceeded for branches (7/1)").
  const current = await withTenant(tenantId, (tx) =>
    tx.select().from(branches)
      .where(and(eq(branches.tenantId, tenantId), eq(branches.isActive, true))),
  );
  await checkQuota(tenantId, "branches", current.length);
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.insert(branches).values({ ...input, tenantId }).returning();
    await recordAuditEvent(auditCtx(tenantId, row.id, audit), {
      action: "branch.created", entityType: "branch", entityId: row.id,
      summary: `Branch "${row.name}" created`, metadata: auditMeta(audit), actorType: audit?.actorType,
    }, tx);
    return row;
  });
}

export async function updateBranch(tenantId: string, branchId: string, input: UpdateBranchInput, audit?: AuditActorInput): Promise<Branch> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(branches).set(input).where(and(eq(branches.id, branchId), eq(branches.tenantId, tenantId))).returning();
    if (!row) throw new BranchNotFoundError();
    await recordAuditEvent(auditCtx(tenantId, branchId, audit), {
      action: "branch.updated", entityType: "branch", entityId: branchId,
      summary: `Branch "${row.name}" updated`, metadata: auditMeta(audit), actorType: audit?.actorType,
    }, tx);
    return row;
  });
}

export async function deleteBranch(tenantId: string, branchId: string, audit?: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(branches).set({ isActive: false }).where(and(eq(branches.id, branchId), eq(branches.tenantId, tenantId))).returning({ id: branches.id });
    if (!row) throw new BranchNotFoundError();
    await recordAuditEvent(auditCtx(tenantId, branchId, audit), {
      action: "branch.deleted", entityType: "branch", entityId: branchId,
      summary: `Branch deactivated`, metadata: auditMeta(audit), actorType: audit?.actorType,
    }, tx);
  });
}

export type UpdateBranchOrderingInput = { acceptingOrders?: boolean; openingHours?: OpeningHours };

export async function updateBranchOrdering(tenantId: string, branchId: string, input: UpdateBranchOrderingInput, audit?: AuditActorInput): Promise<Branch> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(branches).set(input).where(and(eq(branches.id, branchId), eq(branches.tenantId, tenantId))).returning();
    if (!row) throw new BranchNotFoundError();
    await recordAuditEvent(auditCtx(tenantId, branchId, audit), {
      action: "branch.ordering_changed", entityType: "branch", entityId: branchId,
      summary: `Branch ordering settings changed`,
      metadata: auditMeta(audit, { acceptingOrders: input.acceptingOrders ?? null }), actorType: audit?.actorType,
    }, tx);
    return row;
  });
}

export type CreateDeliveryAreaInput = {
  nameEn: string; nameAr: string; deliveryFee: string; minOrderAmount: string; etaMinutes?: number | null; sortOrder?: number;
  /** G4 (#226): null/absent = no governorate ("Other areas"). */
  governorateId?: string | null;
};
export type UpdateDeliveryAreaInput = Partial<CreateDeliveryAreaInput & { isActive: boolean }>;

export async function listDeliveryAreas(tenantId: string, branchId: string): Promise<DeliveryArea[]> {
  return withTenant(tenantId, (tx) =>
    tx.select().from(deliveryAreas)
      .where(and(eq(deliveryAreas.tenantId, tenantId), eq(deliveryAreas.branchId, branchId)))
      .orderBy(deliveryAreas.sortOrder),
  );
}

/** All of a tenant's delivery areas across every branch, in one query (avoids an
 * N+1 when a page needs areas grouped by branch). RLS scopes rows to the tenant. */
export async function listDeliveryAreasForTenant(tenantId: string): Promise<DeliveryArea[]> {
  return withTenant(tenantId, (tx) =>
    tx.select().from(deliveryAreas)
      .where(eq(deliveryAreas.tenantId, tenantId))
      .orderBy(deliveryAreas.branchId, deliveryAreas.sortOrder),
  );
}

/**
 * A governorate id must be this store's. The foreign key alone does not say
 * so — Postgres checks it without row-level security — so it is looked up
 * here, through RLS.
 */
async function assertOwnGovernorate(tx: Tx, governorateId: string | null | undefined): Promise<void> {
  if (!governorateId) return;
  const [g] = await tx.select({ id: deliveryGovernorates.id }).from(deliveryGovernorates).where(eq(deliveryGovernorates.id, governorateId)).limit(1);
  if (!g) throw new DeliveryAreaInputError("Unknown governorate");
}

/** The longest ETA an area may promise: one day. Shared by edit, create and import. */
export const MAX_AREA_ETA_MINUTES = 1440;

function assertEta(etaMinutes: number | null | undefined): void {
  if (etaMinutes === null || etaMinutes === undefined) return;
  if (!Number.isInteger(etaMinutes) || etaMinutes < 0 || etaMinutes > MAX_AREA_ETA_MINUTES) {
    throw new DeliveryAreaInputError(`ETA must be a whole number of minutes, at most ${MAX_AREA_ETA_MINUTES}`);
  }
}

export async function createDeliveryArea(tenantId: string, branchId: string, input: CreateDeliveryAreaInput, audit?: AuditActorInput): Promise<DeliveryArea> {
  assertEta(input.etaMinutes);
  return withTenant(tenantId, async (tx) => {
    await assertOwnGovernorate(tx, input.governorateId);
    const [row] = await tx.insert(deliveryAreas).values({ ...input, tenantId, branchId }).returning();
    await recordAuditEvent(auditCtx(tenantId, branchId, audit), {
      action: "branch.delivery_area.created", entityType: "delivery_area", entityId: row.id,
      summary: `Delivery area "${row.nameEn}" created`, metadata: auditMeta(audit, { branchId }), actorType: audit?.actorType,
    }, tx);
    return row;
  });
}

export async function updateDeliveryArea(tenantId: string, areaId: string, input: UpdateDeliveryAreaInput, audit?: AuditActorInput): Promise<DeliveryArea> {
  assertEta(input.etaMinutes);
  return withTenant(tenantId, async (tx) => {
    await assertOwnGovernorate(tx, input.governorateId);
    const [row] = await tx.update(deliveryAreas).set(input).where(and(eq(deliveryAreas.id, areaId), eq(deliveryAreas.tenantId, tenantId))).returning();
    if (!row) throw new BranchNotFoundError();
    await recordAuditEvent(auditCtx(tenantId, row.branchId, audit), {
      action: "branch.delivery_area.updated", entityType: "delivery_area", entityId: areaId,
      summary: `Delivery area "${row.nameEn}" updated`, metadata: auditMeta(audit), actorType: audit?.actorType,
    }, tx);
    return row;
  });
}

export async function deleteDeliveryArea(tenantId: string, areaId: string, audit?: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.delete(deliveryAreas).where(and(eq(deliveryAreas.id, areaId), eq(deliveryAreas.tenantId, tenantId)));
    await recordAuditEvent(auditCtx(tenantId, null, audit), {
      action: "branch.delivery_area.deleted", entityType: "delivery_area", entityId: areaId,
      summary: `Delivery area deleted`, metadata: auditMeta(audit), actorType: audit?.actorType,
    }, tx);
  });
}

/** The store's governorates (G4, #226), in display order. */
export async function listGovernorates(tenantId: string): Promise<DeliveryGovernorate[]> {
  return withTenant(tenantId, (tx) =>
    tx.select().from(deliveryGovernorates).orderBy(asc(deliveryGovernorates.sortOrder), asc(deliveryGovernorates.nameEn)),
  );
}

/** A merchant-made governorate (no built-in code). Audited. */
export async function createGovernorate(
  tenantId: string, input: { nameEn: string; nameAr: string }, audit?: AuditActorInput,
): Promise<DeliveryGovernorate> {
  const nameEn = input.nameEn.trim();
  const nameAr = input.nameAr.trim();
  if (!nameEn || !nameAr) throw new DeliveryAreaInputError("A governorate needs an English and an Arabic name");
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.insert(deliveryGovernorates).values({ tenantId, nameEn, nameAr, sortOrder: 1000 }).returning();
    await recordAuditEvent(auditCtx(tenantId, null, audit), {
      action: "branch.governorate.created", entityType: "delivery_governorate", entityId: row.id,
      summary: `Governorate "${nameEn}" created`, metadata: auditMeta(audit), actorType: audit?.actorType,
    }, tx);
    return row;
  });
}

const AMOUNT = /^\d+(\.\d{1,2})?$/;

export type ImportDefaultAreasInput = {
  /** ISO 3166-2 codes from the store's country list. */
  codes: string[];
  deliveryFee: string;
  minOrderAmount: string;
  etaMinutes: number | null;
};

export type ImportDefaultAreasResult = {
  governorates: number;
  areasCreated: number;
  /** Already in that governorate in this branch. */
  areasSkipped: number;
  /** The branch's own ungrouped areas the import attached to a governorate
   *  (same name, normalised) instead of adding a second one. */
  areasMatched: { id: string; nameEn: string }[];
};

/** Case, surrounding and repeated spaces do not make a different area. */
const normalizeAreaName = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Imports governorates from the built-in list (spec §3) into one branch:
 * each governorate is created once per store (matched by code), and each of
 * its areas the branch does not already have in that governorate is created
 * ACTIVE at the given fee, minimum and ETA. An area the branch already has
 * WITHOUT a governorate and with the same name (English or Arabic, normalised)
 * is attached to the governorate instead, keeping its own fee, minimum and ETA,
 * and reported in `areasMatched`. One audit event for the whole import.
 *
 * Imports of one store are serialised by a transaction-scoped advisory lock:
 * two at once (a double submit) would otherwise both see no governorate, and
 * the second would fail on the unique index instead of skipping.
 */
export async function importDefaultAreas(
  tenantId: string, branchId: string, input: ImportDefaultAreasInput, audit?: AuditActorInput,
): Promise<ImportDefaultAreasResult> {
  const fee = input.deliveryFee.trim() || "0";
  const min = input.minOrderAmount.trim() || "0";
  if (!AMOUNT.test(fee) || !AMOUNT.test(min)) throw new DeliveryAreaInputError("Fee and minimum must be amounts like 25 or 25.50");
  assertEta(input.etaMinutes);
  const codes = [...new Set(input.codes)];
  if (codes.length === 0) throw new DeliveryAreaInputError("Choose at least one governorate to import");
  const country = (await getTenantById(tenantId))?.country ?? "EG";
  const list = defaultGovernoratesFor(country);
  const chosen = codes.map((c) => {
    const g = list.find((d) => d.code === c);
    if (!g) throw new DeliveryAreaInputError(`"${c}" is not in this store's list`);
    return g;
  });

  return withTenant(tenantId, async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"delivery_areas.import:" + tenantId}))`);
    const [branch] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, branchId)).limit(1);
    if (!branch) throw new BranchNotFoundError();
    const existingGovs = await tx.select().from(deliveryGovernorates).where(inArray(deliveryGovernorates.code, codes));
    const ungrouped = await tx.select({ id: deliveryAreas.id, nameEn: deliveryAreas.nameEn, nameAr: deliveryAreas.nameAr }).from(deliveryAreas)
      .where(and(eq(deliveryAreas.branchId, branchId), isNull(deliveryAreas.governorateId)));
    const areasMatched: ImportDefaultAreasResult["areasMatched"] = [];
    let areasCreated = 0;
    let areasSkipped = 0;
    for (const g of chosen) {
      let gov = existingGovs.find((e) => e.code === g.code);
      if (!gov) {
        [gov] = await tx.insert(deliveryGovernorates)
          .values({ tenantId, code: g.code, nameEn: g.en, nameAr: g.ar, sortOrder: list.indexOf(g) })
          .returning();
      }
      const have = await tx.select({ nameEn: deliveryAreas.nameEn }).from(deliveryAreas)
        .where(and(eq(deliveryAreas.branchId, branchId), eq(deliveryAreas.governorateId, gov.id)));
      const haveNames = new Set(have.map((h) => normalizeAreaName(h.nameEn)));
      for (const [i, area] of g.areas.entries()) {
        if (haveNames.has(normalizeAreaName(area.en))) { areasSkipped++; continue; }
        const mine = ungrouped.findIndex((u) =>
          normalizeAreaName(u.nameEn) === normalizeAreaName(area.en) || normalizeAreaName(u.nameAr) === normalizeAreaName(area.ar));
        if (mine >= 0) {
          const [m] = ungrouped.splice(mine, 1);
          await tx.update(deliveryAreas).set({ governorateId: gov.id }).where(eq(deliveryAreas.id, m.id));
          areasMatched.push({ id: m.id, nameEn: m.nameEn });
          continue;
        }
        await tx.insert(deliveryAreas).values({
          tenantId, branchId, governorateId: gov.id, nameEn: area.en, nameAr: area.ar,
          deliveryFee: fee, minOrderAmount: min, etaMinutes: input.etaMinutes, sortOrder: i,
        });
        areasCreated++;
      }
    }
    await recordAuditEvent(auditCtx(tenantId, branchId, audit), {
      action: "branch.delivery_areas.imported", entityType: "branch", entityId: branchId,
      summary: `Imported ${areasCreated} delivery area(s) from ${chosen.length} governorate(s)${areasMatched.length ? `, attached ${areasMatched.length} existing` : ""}`,
      metadata: auditMeta(audit, {
        codes, deliveryFee: fee, minOrderAmount: min, etaMinutes: input.etaMinutes, areasCreated, areasSkipped,
        areasMatched: areasMatched.map((m) => m.id),
      }),
      actorType: audit?.actorType,
    }, tx);
    return { governorates: chosen.length, areasCreated, areasSkipped, areasMatched };
  });
}
