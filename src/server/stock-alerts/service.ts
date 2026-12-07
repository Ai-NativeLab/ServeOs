import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, count, eq, inArray, isNull, lt, min, ne, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { createI18n, type Locale } from "@/lib/i18n";
import { buildTenantUrl } from "@/lib/urls";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { emailShell, escapeHtml, footnote, linkBlocks, paragraph } from "@/server/email/layout";
import { notificationOutbox } from "@/server/notifications/schema";
import { tenants } from "@/server/tenancy/schema";
import { products, productVariants } from "@/server/catalog/schema";
import { isProductInStock } from "@/server/catalog/stock-rule";
import { customerAudit, type RequestOrigin } from "@/server/customers/self-audit";
import { isWithinLimits, lockRateLimits, recordRateEvent, type RateSubject } from "@/server/customers/rate-limits";
import { RATE_RULES } from "@/server/customers/limits";
import { backInStockOptouts, backInStockRequests } from "./schema";

/**
 * G9 "tell me when it's back".
 *
 * A shopper leaves an address on an out-of-stock product (a signed-in
 * customer with a VERIFIED email uses that email). When the product is
 * published, live and in stock again, `processBackInStock` queues exactly one
 * email per request in the notification outbox — on the same transaction that
 * closes the request — and the outbox worker sends it with the row id as the
 * provider's idempotency key. Every email carries an unsubscribe link that
 * cancels the address's open requests at this store and opts it out.
 */

/** Open requests one address may hold at one store. */
export const MAX_OPEN_PER_ADDRESS = 10;
/** Requests one sweep transaction closes; a sweep runs batches until done or out of time. */
export const BACK_IN_STOCK_BATCH = 200;
/** How long one store's sweep may keep starting new batches. */
const SWEEP_BUDGET_MS = 20_000;
/** Product ids per query when checking which products came back. */
const PRODUCT_CHUNK = 1000;
/** Closed requests (notified or cancelled) still hold the shopper's address; they are deleted this long after closing. */
export const CLOSED_REQUEST_RETENTION_DAYS = 30;
export const BACK_IN_STOCK_TEMPLATE = "back_in_stock";

const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;

export function normalizeEmail(raw: string): string | null {
  const e = raw.trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * The opt-out key for an address at one store: sha256 over a purpose label,
 * the store id and the normalised address. Salted per store and per purpose, so
 * it matches neither the same address at another store nor the plain sha256
 * the customer limit ledger keeps — the opt-out table cannot be joined to
 * either, or looked up with a precomputed table of hashed addresses.
 */
export function optOutHash(tenantId: string, email: string): string {
  return sha256(`serveos:back_in_stock_optout:v1:${tenantId}:${email.trim().toLowerCase()}`);
}

// ── requests ─────────────────────────────────────────────────────────────────

export type BackInStockRequestInput = {
  productId: string;
  email?: string | null;
  locale: Locale;
  /** The signed-in customer, if any. Only a VERIFIED email is used in place of the typed one. */
  customer?: { id: string; email: string; emailVerifiedAt: Date | null } | null;
};

export type BackInStockResult =
  | { ok: true }
  | { ok: false; code: "invalid_email" | "not_found" | "in_stock" | "rate_limited" | "too_many_open" };

async function productState(tx: Tx, tenantId: string, productId: string): Promise<"missing" | "in_stock" | "out_of_stock"> {
  if (!/^[0-9a-f-]{36}$/i.test(productId)) return "missing";
  const [p] = await tx.select().from(products)
    .where(and(eq(products.id, productId), eq(products.tenantId, tenantId), eq(products.isPublished, true), isNull(products.archivedAt)))
    .limit(1);
  if (!p) return "missing";
  const vars = await tx.select({ stockQuantity: productVariants.stockQuantity }).from(productVariants)
    .where(and(eq(productVariants.productId, p.id), eq(productVariants.isActive, true)));
  return isProductInStock(p, vars) ? "in_stock" : "out_of_stock";
}

export async function requestBackInStock(
  tenantId: string, input: BackInStockRequestInput, origin: RequestOrigin, now: Date = new Date(),
): Promise<BackInStockResult> {
  const verified = input.customer?.emailVerifiedAt ? input.customer : null;
  const email = verified ? normalizeEmail(verified.email) : normalizeEmail(input.email ?? "");
  if (!email) return { ok: false, code: "invalid_email" };

  return withTenant(tenantId, async (tx) => {
    const state = await productState(tx, tenantId, input.productId);
    if (state === "missing") return { ok: false, code: "not_found" } as const;
    if (state === "in_stock") return { ok: false, code: "in_stock" } as const;

    await lockRateLimits(tx, tenantId);
    const attempt: RateSubject = { tenantId, kind: "back_in_stock", ip: origin.ip, target: email, customerId: verified?.id ?? null, now };
    if (!(await isWithinLimits(tx, attempt, RATE_RULES.back_in_stock))) return { ok: false, code: "rate_limited" } as const;
    await recordRateEvent(tx, attempt);

    const emailHash = optOutHash(tenantId, email);
    const [optout] = await tx.select().from(backInStockOptouts)
      .where(and(eq(backInStockOptouts.tenantId, tenantId), eq(backInStockOptouts.emailHash, emailHash))).limit(1);
    if (optout) {
      // Only the proven owner of the address can lift an opt-out. Anyone else
      // gets the same answer as a success, so the form is no oracle for which
      // addresses unsubscribed.
      if (!verified) return { ok: true } as const;
      await tx.delete(backInStockOptouts).where(and(eq(backInStockOptouts.tenantId, tenantId), eq(backInStockOptouts.emailHash, emailHash)));
    }

    const [{ open }] = await tx.select({ open: count() }).from(backInStockRequests)
      .where(and(eq(backInStockRequests.tenantId, tenantId), eq(backInStockRequests.email, email), eq(backInStockRequests.status, "open")));
    const [row] = await tx.insert(backInStockRequests).values({
      tenantId, productId: input.productId, email, customerId: verified?.id ?? null, locale: input.locale,
    }).onConflictDoNothing().returning({ id: backInStockRequests.id });
    if (!row) return { ok: true } as const; // already waiting for this product
    if (Number(open) >= MAX_OPEN_PER_ADDRESS) {
      await tx.delete(backInStockRequests).where(eq(backInStockRequests.id, row.id));
      return { ok: false, code: "too_many_open" } as const;
    }
    await recordAuditEvent(customerAudit(tenantId, origin), {
      action: "stock_alert.requested", entityType: "back_in_stock_request", entityId: row.id,
      summary: "Back-in-stock alert requested",
      metadata: { productId: input.productId, viaAccount: Boolean(verified), optOutLifted: Boolean(optout) },
      actorType: "customer",
    }, tx);
    return { ok: true } as const;
  });
}

// ── the email ────────────────────────────────────────────────────────────────

export function backInStockEmail(
  locale: Locale,
  input: { storeName: string; productName: string; storeUrl: string; unsubscribeUrl: string },
): { subject: string; html: string } {
  const i18n = createI18n(locale);
  const { t } = i18n;
  const unsubscribe = `<p style="margin:12px 0 0;color:#6E6459;font-size:12px;line-height:1.6;">${escapeHtml(t("stockAlert.email.unsubscribe", { store: input.storeName }))} <a href="${escapeHtml(input.unsubscribeUrl)}" style="color:#6E6459;">${escapeHtml(t("stockAlert.email.unsubscribeLink"))}</a></p>`;
  return {
    subject: t("stockAlert.email.subject", { product: input.productName, store: input.storeName }),
    html: emailShell(i18n, t("stockAlert.email.heading"), [
      paragraph(t("stockAlert.email.body", { product: input.productName, store: input.storeName })),
      ...linkBlocks(i18n, t("stockAlert.email.cta"), input.storeUrl),
      footnote(t("stockAlert.email.once")),
      unsubscribe,
    ]),
  };
}

// ── the sweep ────────────────────────────────────────────────────────────────

/**
 * Queues one email for every open request whose product is published, not
 * archived and in stock, and closes those requests — a request is never
 * closed without its email or emailed twice, because both happen on one
 * transaction.
 *
 * Driven by the PRODUCTS that came back, not by the oldest requests: a store
 * with thousands of requests for products still sold out must not starve the
 * one shopper whose product returned. Each batch is its own short
 * transaction; batches continue until nothing is due or the time budget is
 * spent (the next sweep picks up the rest).
 */
export async function processBackInStock(
  tenantId: string, now: Date = new Date(), opts: { budgetMs?: number } = {},
): Promise<{ notified: number }> {
  const budget = opts.budgetMs ?? SWEEP_BUDGET_MS;
  const started = Date.now();
  let notified = 0;
  for (;;) {
    const batch = await sweepBatch(tenantId, now);
    notified += batch.notified;
    if (!batch.more || Date.now() - started >= budget) break;
  }
  return { notified };
}

/** Products (ids) with open requests that the storefront would now show as in stock. */
async function restockedProductsWithRequests(tx: Tx, tenantId: string) {
  const waiting = await tx.selectDistinct({ productId: backInStockRequests.productId }).from(backInStockRequests)
    .where(and(eq(backInStockRequests.tenantId, tenantId), eq(backInStockRequests.status, "open")));
  const back = new Map<string, typeof products.$inferSelect>();
  for (let i = 0; i < waiting.length; i += PRODUCT_CHUNK) {
    const ids = waiting.slice(i, i + PRODUCT_CHUNK).map((w) => w.productId);
    const prods = await tx.select().from(products)
      .where(and(inArray(products.id, ids), eq(products.isPublished, true), isNull(products.archivedAt)));
    if (prods.length === 0) continue;
    const vars = await tx.select({ productId: productVariants.productId, stockQuantity: productVariants.stockQuantity })
      .from(productVariants).where(and(inArray(productVariants.productId, prods.map((p) => p.id)), eq(productVariants.isActive, true)));
    for (const p of prods) if (isProductInStock(p, vars.filter((v) => v.productId === p.id))) back.set(p.id, p);
  }
  return back;
}

async function sweepBatch(tenantId: string, now: Date): Promise<{ notified: number; more: boolean }> {
  return withTenant(tenantId, async (tx) => {
    const [tenant] = await tx.select({ name: tenants.name, slug: tenants.slug }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
    if (!tenant) return { notified: 0, more: false };
    const back = await restockedProductsWithRequests(tx, tenantId);
    if (back.size === 0) return { notified: 0, more: false };

    // Lock the rows we close, so two sweeps never both email one request.
    const due = await tx.select().from(backInStockRequests)
      .where(and(eq(backInStockRequests.tenantId, tenantId), eq(backInStockRequests.status, "open"), inArray(backInStockRequests.productId, [...back.keys()])))
      .orderBy(asc(backInStockRequests.createdAt)).limit(BACK_IN_STOCK_BATCH).for("update", { skipLocked: true });

    let notified = 0;
    for (const req of due) {
      const product = back.get(req.productId)!;
      const secret = randomBytes(24).toString("base64url");
      await tx.update(backInStockRequests)
        .set({ status: "notified", notifiedAt: now, closedAt: now, unsubscribeHash: sha256(secret) })
        .where(eq(backInStockRequests.id, req.id));
      const locale: Locale = req.locale === "ar" ? "ar" : "en";
      const message = backInStockEmail(locale, {
        storeName: tenant.name,
        productName: locale === "ar" ? product.nameAr || product.nameEn : product.nameEn,
        storeUrl: buildTenantUrl(tenant.slug, "/"),
        unsubscribeUrl: buildTenantUrl(tenant.slug, `/back-in-stock/unsubscribe?token=${req.id}.${secret}`),
      });
      const [mail] = await tx.insert(notificationOutbox).values({
        tenantId, toEmail: req.email, subject: message.subject, template: BACK_IN_STOCK_TEMPLATE,
        payload: { html: message.html, productId: product.id, requestId: req.id },
      }).returning({ id: notificationOutbox.id });
      await recordAuditEvent({ tenantId, actorUserId: null, fingerprint: emptyFingerprint() }, {
        action: "stock_alert.notified", entityType: "back_in_stock_request", entityId: req.id,
        summary: "Back-in-stock email queued", metadata: { productId: product.id, outboxId: mail.id },
        actorType: "system",
      }, tx);
      notified++;
    }
    return { notified, more: due.length === BACK_IN_STOCK_BATCH };
  });
}

/** The daily worker's pass over every store that has open requests. */
export async function processBackInStockAllTenants(now: Date = new Date()): Promise<{ notified: number }> {
  const all = await db.select({ id: tenants.id }).from(tenants);
  let notified = 0;
  for (const t of all) notified += (await processBackInStock(t.id, now)).notified;
  return { notified };
}

/**
 * Housekeeping on the daily tick: deletes requests that closed (emailed or
 * cancelled) more than CLOSED_REQUEST_RETENTION_DAYS ago — once closed, the
 * shopper's address serves nothing but the unsubscribe link in an email
 * already sent, and an old link failing only means "already unsubscribed".
 * Opt-outs are kept (they hold no address, only a salted hash). FORCE RLS,
 * so store by store, with one summary event where something was removed.
 */
export async function purgeClosedBackInStockRequests(now: Date = new Date()): Promise<{ requests: number }> {
  const before = new Date(now.getTime() - CLOSED_REQUEST_RETENTION_DAYS * 24 * 60 * 60_000);
  const stores = await db.select({ id: tenants.id }).from(tenants);
  let total = 0;
  for (const store of stores) {
    total += await withTenant(store.id, async (tx) => {
      const removed = await tx.delete(backInStockRequests)
        .where(and(eq(backInStockRequests.tenantId, store.id), ne(backInStockRequests.status, "open"), lt(backInStockRequests.closedAt, before)))
        .returning({ id: backInStockRequests.id });
      if (removed.length > 0) {
        await recordAuditEvent({ tenantId: store.id, actorUserId: null, fingerprint: emptyFingerprint() }, {
          action: "stock_alert.requests_purged", entityType: "back_in_stock_request", entityId: "closed_requests",
          summary: `Deleted ${removed.length} back-in-stock requests closed more than ${CLOSED_REQUEST_RETENTION_DAYS} days ago`,
          metadata: { requests: removed.length, closedBefore: before.toISOString() }, actorType: "system",
        }, tx);
      }
      return removed.length;
    });
  }
  return { requests: total };
}

// ── unsubscribe ──────────────────────────────────────────────────────────────

async function findByToken(tx: Tx, token: string) {
  const [id, secret] = token.split(".");
  if (!id || !secret || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await tx.select().from(backInStockRequests).where(eq(backInStockRequests.id, id)).limit(1);
  if (!row?.unsubscribeHash) return null;
  const a = Buffer.from(row.unsubscribeHash, "hex");
  const b = Buffer.from(sha256(secret), "hex");
  return a.length === b.length && timingSafeEqual(a, b) ? row : null;
}

export async function isUnsubscribeTokenUsable(tenantId: string, token: string): Promise<boolean> {
  return withTenant(tenantId, async (tx) => (await findByToken(tx, token)) !== null);
}

/** Cancels every open request for the link's address at this store and opts the address out. */
export async function unsubscribeBackInStock(tenantId: string, token: string, origin: RequestOrigin, now: Date = new Date()): Promise<{ ok: boolean }> {
  return withTenant(tenantId, async (tx) => {
    const row = await findByToken(tx, token);
    if (!row) return { ok: false };
    const cancelled = await tx.update(backInStockRequests)
      .set({ status: "cancelled", closedAt: now })
      .where(and(eq(backInStockRequests.tenantId, tenantId), eq(backInStockRequests.email, row.email), eq(backInStockRequests.status, "open")))
      .returning({ id: backInStockRequests.id });
    await tx.insert(backInStockOptouts).values({ tenantId, emailHash: optOutHash(tenantId, row.email) }).onConflictDoNothing();
    await recordAuditEvent(customerAudit(tenantId, origin), {
      action: "stock_alert.unsubscribed", entityType: "back_in_stock_request", entityId: row.id,
      summary: "Back-in-stock emails unsubscribed", metadata: { cancelledOpen: cancelled.length },
      actorType: "customer",
    }, tx);
    return { ok: true };
  });
}

// ── merchant demand ──────────────────────────────────────────────────────────

export type DemandRow = { productId: string; nameEn: string; nameAr: string; open: number; oldest: Date; inStock: boolean; isPublished: boolean };

/** Open requests per product, most wanted first. Addresses are never returned. */
export async function listBackInStockDemand(tenantId: string): Promise<DemandRow[]> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.select({
      productId: backInStockRequests.productId,
      open: sql<number>`count(*)::int`,
      oldest: min(backInStockRequests.createdAt),
    }).from(backInStockRequests)
      .where(and(eq(backInStockRequests.tenantId, tenantId), eq(backInStockRequests.status, "open")))
      .groupBy(backInStockRequests.productId);
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.productId);
    const prods = await tx.select().from(products).where(inArray(products.id, ids));
    const vars = await tx.select({ productId: productVariants.productId, stockQuantity: productVariants.stockQuantity })
      .from(productVariants).where(and(inArray(productVariants.productId, ids), eq(productVariants.isActive, true)));
    const byId = new Map(prods.map((p) => [p.id, p]));
    return rows
      .filter((r) => byId.has(r.productId))
      .map((r) => {
        const p = byId.get(r.productId)!;
        return {
          productId: r.productId, nameEn: p.nameEn, nameAr: p.nameAr, open: Number(r.open),
          oldest: r.oldest ? new Date(r.oldest) : new Date(), isPublished: p.isPublished,
          inStock: isProductInStock(p, vars.filter((v) => v.productId === p.id)),
        };
      })
      .sort((a, b) => b.open - a.open || a.oldest.getTime() - b.oldest.getTime());
  });
}
