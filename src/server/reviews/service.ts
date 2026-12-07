import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { orders, orderItems } from "@/server/ordering/schema";
import { products } from "@/server/catalog/schema";
import { bumpCatalogVersion } from "@/server/catalog/version";
import { customerAudit, type RequestOrigin } from "@/server/customers/self-audit";
import { isWithinLimits, lockRateLimits, recordRateEvent, type RateSubject } from "@/server/customers/rate-limits";
import { RATE_RULES } from "@/server/customers/limits";
import { productReviews, type ReviewStatus } from "./schema";
import { ReviewNotFoundError } from "./errors";

/**
 * G9 reviews and ratings. Proof of purchase is the order's status link — the
 * same thing that already authorises the order page — and only a COMPLETED
 * order's lines can be reviewed, one review per line. Reviews start pending;
 * the merchant approves, hides and replies. Only approved reviews are shown
 * or counted. Text is plain: tags and control characters are removed before
 * storing, and React escapes on render.
 */

export const REVIEW_BODY_MAX = 1000;
export const REPLY_MAX = 1000;
export const STOREFRONT_REVIEWS_LIMIT = 20;

/** Plain text only: no tags, no control characters, tidy whitespace, capped. */
export function sanitizeReviewText(raw: string, max: number): string {
  return raw
    // Whole tags (and comments) only, so "I <3 this" keeps its text.
    .replace(/<!--[\s\S]*?-->|<\/?[a-z!][^>]*>/gi, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, max);
}

/** The reviewer as shown publicly: the first word of the name on the order. */
export function firstNameOf(name: string): string {
  return (name.trim().split(/\s+/)[0] ?? "").slice(0, 40);
}

// ── shopper side ─────────────────────────────────────────────────────────────

export type ReviewableOrder = {
  orderId: string;
  completed: boolean;
  lines: Array<{
    orderItemId: string; productId: string; nameEn: string; nameAr: string;
    review: { rating: number; status: ReviewStatus } | null;
  }>;
};

/** The order a status link names, with each line's review (if any). Null for an unknown token. */
export async function getReviewableOrder(tenantId: string, statusToken: string): Promise<ReviewableOrder | null> {
  return withTenant(tenantId, async (tx) => {
    const [order] = await tx.select({ id: orders.id, status: orders.status }).from(orders)
      .where(and(eq(orders.tenantId, tenantId), eq(orders.statusToken, statusToken))).limit(1);
    if (!order) return null;
    const lines = await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id));
    const reviews = lines.length === 0 ? [] : await tx.select().from(productReviews)
      .where(inArray(productReviews.orderItemId, lines.map((l) => l.id)));
    const byLine = new Map(reviews.map((r) => [r.orderItemId, r]));
    return {
      orderId: order.id,
      completed: order.status === "completed",
      lines: lines.map((l) => {
        const r = byLine.get(l.id);
        return {
          orderItemId: l.id, productId: l.productId, nameEn: l.nameEn, nameAr: l.nameAr,
          review: r ? { rating: r.rating, status: r.status } : null,
        };
      }),
    };
  });
}

export type SubmitReviewInput = { statusToken: string; orderItemId: string; rating: number; body?: string | null };
export type SubmitReviewResult =
  | { ok: true }
  | { ok: false; code: "invalid" | "not_found" | "not_completed" | "already_reviewed" | "rate_limited" };

export async function submitReview(
  tenantId: string, input: SubmitReviewInput, origin: RequestOrigin, now: Date = new Date(),
): Promise<SubmitReviewResult> {
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) return { ok: false, code: "invalid" };
  const body = input.body ? sanitizeReviewText(input.body, REVIEW_BODY_MAX) : "";

  return withTenant(tenantId, async (tx) => {
    // Every attempt counts — a refused one too — so the limit also bounds
    // probing for order lines and tokens.
    await lockRateLimits(tx, tenantId);
    const attempt: RateSubject = { tenantId, kind: "review", ip: origin.ip, target: input.statusToken, customerId: null, now };
    if (!(await isWithinLimits(tx, attempt, RATE_RULES.review))) return { ok: false, code: "rate_limited" } as const;
    await recordRateEvent(tx, attempt);

    const [order] = await tx.select().from(orders)
      .where(and(eq(orders.tenantId, tenantId), eq(orders.statusToken, input.statusToken))).limit(1);
    if (!order) return { ok: false, code: "not_found" } as const;
    const uuidLike = /^[0-9a-f-]{36}$/i.test(input.orderItemId);
    const [line] = uuidLike ? await tx.select().from(orderItems)
      .where(and(eq(orderItems.id, input.orderItemId), eq(orderItems.orderId, order.id))).limit(1) : [];
    if (!line) return { ok: false, code: "not_found" } as const;
    if (order.status !== "completed") return { ok: false, code: "not_completed" } as const;
    const [product] = await tx.select({ id: products.id }).from(products).where(eq(products.id, line.productId)).limit(1);
    if (!product) return { ok: false, code: "not_found" } as const;

    const [row] = await tx.insert(productReviews).values({
      tenantId, productId: line.productId, orderId: order.id, orderItemId: line.id,
      customerId: order.customerId, reviewerFirstName: firstNameOf(order.customerName),
      rating: input.rating, body: body || null,
    }).onConflictDoNothing({ target: productReviews.orderItemId }).returning();
    if (!row) return { ok: false, code: "already_reviewed" } as const;

    await recordAuditEvent(customerAudit(tenantId, origin), {
      action: "review.submitted", entityType: "product_review", entityId: row.id,
      summary: `Review submitted (${row.rating}/5)`,
      metadata: { productId: row.productId, orderId: order.id, rating: row.rating },
      actorType: "customer",
    }, tx);
    return { ok: true } as const;
  });
}

export type StorefrontReview = { id: string; firstName: string; rating: number; body: string | null; reply: string | null; createdAt: string };

/** The latest approved reviews of one product — what the storefront shows. */
export async function listApprovedReviews(tenantId: string, productId: string, limit = STOREFRONT_REVIEWS_LIMIT): Promise<StorefrontReview[]> {
  const rows = await withTenant(tenantId, (tx) => tx.select().from(productReviews)
    .where(and(eq(productReviews.tenantId, tenantId), eq(productReviews.productId, productId), eq(productReviews.status, "approved")))
    .orderBy(desc(productReviews.createdAt)).limit(limit));
  return rows.map((r) => ({
    id: r.id, firstName: r.reviewerFirstName, rating: r.rating, body: r.body, reply: r.reply, createdAt: r.createdAt.toISOString(),
  }));
}

/** Average (one decimal) and count of APPROVED reviews per product, on the caller's transaction. */
export async function ratingsForProducts(tx: Tx, productIds: string[]): Promise<Map<string, { average: number; count: number }>> {
  if (productIds.length === 0) return new Map();
  const rows = await tx.select({
    productId: productReviews.productId,
    avg: sql<string>`avg(${productReviews.rating})`,
    n: sql<number>`count(*)::int`,
  }).from(productReviews)
    .where(and(inArray(productReviews.productId, productIds), eq(productReviews.status, "approved")))
    .groupBy(productReviews.productId);
  return new Map(rows.map((r) => [r.productId, { average: Math.round(Number(r.avg) * 10) / 10, count: Number(r.n) }]));
}

// ── merchant side ────────────────────────────────────────────────────────────

export type ModerationRow = {
  id: string; productId: string; productNameEn: string; productNameAr: string;
  firstName: string; rating: number; body: string | null; status: ReviewStatus;
  reply: string | null; createdAt: Date;
};

export async function listReviewsForModeration(
  tenantId: string, opts: { status?: ReviewStatus; limit?: number; offset?: number } = {},
): Promise<ModerationRow[]> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.select({
      id: productReviews.id, productId: productReviews.productId,
      productNameEn: products.nameEn, productNameAr: products.nameAr,
      firstName: productReviews.reviewerFirstName, rating: productReviews.rating, body: productReviews.body,
      status: productReviews.status, reply: productReviews.reply, createdAt: productReviews.createdAt,
    }).from(productReviews)
      .innerJoin(products, eq(products.id, productReviews.productId))
      .where(and(eq(productReviews.tenantId, tenantId), opts.status ? eq(productReviews.status, opts.status) : undefined))
      .orderBy(desc(productReviews.createdAt))
      .limit(opts.limit ?? 50).offset(opts.offset ?? 0);
    return rows;
  });
}

export async function reviewCounts(tenantId: string): Promise<Record<ReviewStatus, number>> {
  const rows = await withTenant(tenantId, (tx) => tx.select({ status: productReviews.status, n: sql<number>`count(*)::int` })
    .from(productReviews).where(eq(productReviews.tenantId, tenantId)).groupBy(productReviews.status));
  const out: Record<ReviewStatus, number> = { pending: 0, approved: 0, hidden: 0 };
  for (const r of rows) out[r.status] = Number(r.n);
  return out;
}

function staffCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

async function moderate(tenantId: string, reviewId: string, status: "approved" | "hidden", audit?: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(productReviews)
      .set({ status, moderatedAt: new Date(), moderatedByUserId: audit?.actorUserId ?? null })
      .where(and(eq(productReviews.id, reviewId), eq(productReviews.tenantId, tenantId)))
      .returning();
    if (!row) throw new ReviewNotFoundError();
    await recordAuditEvent(staffCtx(tenantId, audit), {
      action: status === "approved" ? "review.approved" : "review.hidden",
      entityType: "product_review", entityId: row.id,
      summary: `Review ${status === "approved" ? "approved" : "hidden"} (${row.rating}/5)`,
      metadata: { roleKey: audit?.roleKey ?? null, productId: row.productId }, actorType: audit?.actorType,
    }, tx);
    // The rating shown on the menu moved; let caches that key on it refresh.
    await bumpCatalogVersion(tenantId, tx);
  });
}

export async function approveReview(tenantId: string, reviewId: string, audit?: AuditActorInput): Promise<void> {
  return moderate(tenantId, reviewId, "approved", audit);
}

export async function hideReview(tenantId: string, reviewId: string, audit?: AuditActorInput): Promise<void> {
  return moderate(tenantId, reviewId, "hidden", audit);
}

/** Sets (or, with an empty text, clears) the store's public reply. */
export async function replyToReview(tenantId: string, reviewId: string, rawReply: string, audit?: AuditActorInput): Promise<void> {
  const reply = sanitizeReviewText(rawReply, REPLY_MAX);
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(productReviews)
      .set({ reply: reply || null, repliedAt: reply ? new Date() : null })
      .where(and(eq(productReviews.id, reviewId), eq(productReviews.tenantId, tenantId)))
      .returning();
    if (!row) throw new ReviewNotFoundError();
    await recordAuditEvent(staffCtx(tenantId, audit), {
      action: "review.replied", entityType: "product_review", entityId: row.id,
      summary: reply ? "Reply posted" : "Reply removed",
      metadata: { roleKey: audit?.roleKey ?? null, productId: row.productId }, actorType: audit?.actorType,
    }, tx);
  });
}
