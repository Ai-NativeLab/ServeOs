import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { customers } from "@/server/customers/schema";
import { orders } from "@/server/ordering/schema";
import { orderPayments } from "@/server/pos/tender-schema";
import { tenants } from "@/server/tenancy/schema";
import { db } from "@/db/client";
import {
  cumulativeShare, earnPoints, fromMinor, minorToMoney, planRedemption, refundLoyaltyShare, toMinor,
  type LoyaltyRules, type RedemptionPlan,
} from "@/lib/loyalty";
import { loyaltyLedger, loyaltyPrograms, loyaltyWallets, type LoyaltyCurrency, type LoyaltyLedgerEntry } from "./schema";
import { getLoyaltyRulesTx, isProgrammeOn, type LoyaltyActor } from "./program";
import {
  appendEntries, findWallet, lockWallet, lockWalletById, lotExpiry, orderLoyaltyTx, settleExpiry, walletBalance,
  type LoyaltyCtx, type WalletBalance,
} from "./ledger";
import { LoyaltyBalanceChangedError, LoyaltyUnavailableError, LoyaltyValidationError, RefundLoyaltySplitError } from "./errors";

function auditCtx(ctx: LoyaltyCtx) {
  return { tenantId: ctx.tenantId, branchId: ctx.branchId ?? null, actorUserId: ctx.actorUserId, fingerprint: ctx.fingerprint };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export type CustomerLoyalty = {
  rules: LoyaltyRules;
  /** False when the account has no verified phone: the balance is the handset's (spec §2). */
  phoneVerified: boolean;
  balance: WalletBalance | null;
};

/**
 * A signed-in customer's balances, for the account page and checkout. Null
 * when the tenant runs no programme. A wallet is reached only through the
 * account's VERIFIED phone.
 */
export async function getCustomerLoyalty(tenantId: string, customerId: string, now = new Date()): Promise<CustomerLoyalty | null> {
  return withTenant(tenantId, async (tx) => {
    const rules = await getLoyaltyRulesTx(tx);
    if (!isProgrammeOn(rules)) return null;
    const [customer] = await tx.select({ phone: customers.phone, phoneVerifiedAt: customers.phoneVerifiedAt })
      .from(customers).where(eq(customers.id, customerId)).limit(1);
    if (!customer?.phone || !customer.phoneVerifiedAt) return { rules, phoneVerified: false, balance: null };
    const wallet = await findWallet(tx, customer.phone);
    return { rules, phoneVerified: true, balance: wallet ? await walletBalance(tx, wallet.id, now) : null };
  });
}

/** A phone's balances (the till's lookup, the dashboard). Null when there is no wallet. */
export async function getPhoneBalance(tenantId: string, phone: string, now = new Date()): Promise<{ walletId: string; balance: WalletBalance } | null> {
  return withTenant(tenantId, async (tx) => {
    const wallet = await findWallet(tx, phone);
    return wallet ? { walletId: wallet.id, balance: await walletBalance(tx, wallet.id, now) } : null;
  });
}

// ---------------------------------------------------------------------------
// Web checkout: spend at placement (spec §1, §4, §8)
// ---------------------------------------------------------------------------

export type WebLoyaltyRequest = {
  useCredit?: boolean;
  usePoints?: boolean;
  /** What the page showed. Compared, never trusted. */
  expectedCredit?: number;
  expectedPoints?: number;
};

/**
 * Spends a signed-in customer's points and credit on an order being placed,
 * on placeOrder's transaction, after every discount and VAT — on the final
 * total, as TENDERS (spec §5): the order's figures do not change.
 *
 * Atomic (spec §4): under the wallet lock, so a second checkout racing for the
 * same balance re-reads it after the first commits. If what is left differs
 * from what the page showed, the order is refused (nothing written).
 */
export async function redeemForWebOrderTx(tx: Tx, ctx: LoyaltyCtx, input: {
  orderId: string; orderNumber: number; customerId: string | undefined; totalMinor: number; request: WebLoyaltyRequest; now: Date;
}): Promise<RedemptionPlan> {
  const none: RedemptionPlan = { points: 0, pointsValueMinor: 0, creditMinor: 0 };
  const { request } = input;
  if (!request.useCredit && !request.usePoints) return none;
  const rules = await getLoyaltyRulesTx(tx);
  if (!isProgrammeOn(rules)) throw new LoyaltyUnavailableError("no programme");
  if (!input.customerId) throw new LoyaltyUnavailableError("sign in to use a balance");
  const [customer] = await tx.select({ phone: customers.phone, phoneVerifiedAt: customers.phoneVerifiedAt })
    .from(customers).where(eq(customers.id, input.customerId)).limit(1);
  if (!customer?.phone || !customer.phoneVerifiedAt) throw new LoyaltyUnavailableError("verify your phone to use a balance");

  const wallet = await lockWallet(tx, ctx.tenantId, customer.phone, { create: false });
  let plan = none;
  if (wallet) {
    await settleExpiry(tx, ctx, wallet.id, input.now);
    const bal = await walletBalance(tx, wallet.id, input.now);
    plan = planRedemption({
      totalMinor: input.totalMinor, creditMinor: bal.creditMinor, points: bal.points, rules,
      useCredit: Boolean(request.useCredit), usePoints: Boolean(request.usePoints),
    });
  }
  if (request.expectedCredit !== undefined && toMinor(request.expectedCredit) !== plan.creditMinor) throw new LoyaltyBalanceChangedError();
  if (request.expectedPoints !== undefined && Math.round(request.expectedPoints) !== plan.points) throw new LoyaltyBalanceChangedError();
  if (!wallet || (plan.creditMinor === 0 && plan.points === 0)) return plan;

  await appendEntries(tx, ctx, wallet.id, [
    { currency: "points", entryType: "redeem", amount: -plan.points, valueMinor: plan.pointsValueMinor, orderId: input.orderId },
    { currency: "credit", entryType: "redeem", amount: -plan.creditMinor, orderId: input.orderId },
  ]);
  await recordAuditEvent(auditCtx(ctx), {
    action: "loyalty.redeemed", entityType: "order", entityId: input.orderId,
    summary: `Order #${input.orderNumber} paid ${minorToMoney(plan.creditMinor)} with store credit and ${plan.points} points (${minorToMoney(plan.pointsValueMinor)})`,
    metadata: { walletId: wallet.id, credit: minorToMoney(plan.creditMinor), points: plan.points, pointsValue: minorToMoney(plan.pointsValueMinor) },
    actorType: ctx.actorType,
  }, tx);
  return plan;
}

// ---------------------------------------------------------------------------
// Earning on completion (spec §1)
// ---------------------------------------------------------------------------

export type EarnOrder = {
  id: string;
  orderNumber: number;
  total: string;
  deliveryFee: string;
  customerId: string | null;
  customerPhone: string;
};

/**
 * Credits the points an order earned, when it COMPLETES (spec §1) — web and
 * WhatsApp orders on the transition to `completed`, a till sale when it is
 * recorded paid (including a replayed offline sale). On the caller's
 * transaction. Earned on what was paid in money after every discount, VAT
 * and service charge included, delivery fee and any credit or points used
 * excluded. Once per order (a unique index backs the check).
 *
 * The wallet is the signed-in account's VERIFIED phone when there is one,
 * otherwise the order's phone (spec §2). Returns the points credited.
 */
export async function earnForOrderTx(tx: Tx, ctx: LoyaltyCtx, order: EarnOrder, now = new Date()): Promise<number> {
  const rules = await getLoyaltyRulesTx(tx);
  if (!rules?.pointsEnabled) return 0;
  const spent = await orderLoyaltyTx(tx, order.id);
  if (spent.pointsEarned > 0) return 0;
  const base = toMinor(order.total) - toMinor(order.deliveryFee) - spent.creditSpentMinor - spent.pointsValueSpentMinor;
  const points = earnPoints(base, rules);
  if (points <= 0) return 0;
  let phone: string | null = order.customerPhone;
  if (order.customerId) {
    const [c] = await tx.select({ phone: customers.phone, phoneVerifiedAt: customers.phoneVerifiedAt })
      .from(customers).where(eq(customers.id, order.customerId)).limit(1);
    if (c?.phone && c.phoneVerifiedAt) phone = c.phone;
  }
  const wallet = await lockWallet(tx, ctx.tenantId, phone, { create: true });
  if (!wallet) return 0;
  // Re-checked under the lock: two completions of one order cannot both earn.
  if ((await orderLoyaltyTx(tx, order.id)).pointsEarned > 0) return 0;
  const expiresAt = lotExpiry(now, rules);
  await appendEntries(tx, ctx, wallet.id, [{ currency: "points", entryType: "earn", amount: points, orderId: order.id, expiresAt }]);
  await recordAuditEvent(auditCtx(ctx), {
    action: "loyalty.earned", entityType: "order", entityId: order.id,
    summary: `Order #${order.orderNumber} earned ${points} points`,
    metadata: { walletId: wallet.id, points, earnBase: minorToMoney(base), expiresAt: expiresAt.toISOString() },
    actorType: ctx.actorType,
  }, tx);
  return points;
}

export type SweepOptions = {
  /** Wallets settled per transaction. */
  batchSize?: number;
  /** Stop starting new batches after this long; the next run carries on. */
  budgetMs?: number;
  clock?: () => number;
};

/**
 * Wallets with a points lot past its date that has no `expire` entry yet and
 * a positive points balance — everything the sweep may still have to write,
 * however long ago it fell due (review #6). After `cursor`, in id order.
 */
async function walletsWithDueLots(tx: Tx, now: Date, opts: { cursor?: string | null; limit?: number } = {}): Promise<string[]> {
  const { rows } = await tx.execute<{ wallet_id: string }>(sql`
    SELECT d.wallet_id FROM loyalty_ledger d
    WHERE d.currency = 'points' AND d.amount > 0 AND d.entry_type <> 'expire' AND d.expires_at <= ${now}
      ${opts.cursor ? sql`AND d.wallet_id > ${opts.cursor}` : sql``}
      AND d.id NOT IN (SELECT x.source_entry_id FROM loyalty_ledger x WHERE x.entry_type = 'expire' AND x.source_entry_id IS NOT NULL)
      AND d.wallet_id IN (SELECT b.wallet_id FROM loyalty_ledger b WHERE b.currency = 'points' GROUP BY b.wallet_id HAVING SUM(b.amount) > 0)
    GROUP BY d.wallet_id ORDER BY d.wallet_id
    ${opts.limit ? sql`LIMIT ${opts.limit}` : sql``}`);
  return rows.map((r) => r.wallet_id);
}

/**
 * The daily sweep (spec §1, §6): writes `expire` entries for EVERY lot past
 * its date with points left in it — not a recent window (review #6) — in
 * batches of `batchSize` wallets, each batch its own transaction, starting no
 * new batch once `budgetMs` is spent (`complete: false`; the next run picks up
 * what is left, since settled wallets drop out of the candidates). A spend
 * settles expiry itself under the wallet lock, and balances leave expired
 * points out before they are written, so the sweep keeps the ledger and the
 * liability report current.
 */
export async function sweepLoyaltyExpiry(now = new Date(), opts: SweepOptions = {}): Promise<{ tenants: number; wallets: number; points: number; complete: boolean }> {
  const batchSize = opts.batchSize ?? 200;
  // The daily worker runs other jobs in the same invocation and sets no
  // maxDuration: 20 s of new batches leaves headroom under the platform's limit.
  const budgetMs = opts.budgetMs ?? 20_000;
  const clock = opts.clock ?? Date.now;
  const started = clock();
  let batches = 0;
  const all = await db.select({ id: tenants.id }).from(tenants);
  let tenantCount = 0;
  let walletCount = 0;
  let pointCount = 0;
  for (const t of all) {
    const ctx: LoyaltyCtx = { tenantId: t.id, actorUserId: null, actorType: "system", fingerprint: emptyFingerprint() };
    let cursor: string | null = null;
    let touched = false;
    for (;;) {
      if (batches > 0 && clock() - started >= budgetMs) {
        if (touched) tenantCount++;
        return { tenants: tenantCount, wallets: walletCount, points: pointCount, complete: false };
      }
      const batch: { ids: string[]; wallets: number; points: number } | null = await withTenant(t.id, async (tx) => {
        const [program] = await tx.select({ id: loyaltyPrograms.tenantId }).from(loyaltyPrograms).limit(1);
        if (!program) return null;
        const ids = await walletsWithDueLots(tx, now, { cursor, limit: batchSize });
        let wallets = 0;
        let points = 0;
        for (const id of ids) {
          await lockWalletById(tx, t.id, id);
          const n = await settleExpiry(tx, ctx, id, now);
          if (n > 0) { wallets++; points += n; }
        }
        return { ids, wallets, points };
      });
      if (!batch) break;
      batches++;
      touched = true;
      walletCount += batch.wallets;
      pointCount += batch.points;
      if (batch.ids.length < batchSize) break;
      cursor = batch.ids[batch.ids.length - 1];
    }
    if (touched) tenantCount++;
  }
  return { tenants: tenantCount, wallets: walletCount, points: pointCount, complete: true };
}

// ---------------------------------------------------------------------------
// Cancel / reject: give everything back (spec §7)
// ---------------------------------------------------------------------------

/**
 * Returns what a cancelled or rejected order spent and reverses what it
 * earned, on the transition's transaction. A no-op (no write, no event) for an
 * order that touched no wallet — every order of a tenant without a programme.
 */
export async function releaseOrderLoyaltyTx(tx: Tx, ctx: LoyaltyCtx, input: { orderId: string; now?: Date; reason?: string }): Promise<void> {
  const before = await orderLoyaltyTx(tx, input.orderId);
  if (!before.walletId) return;
  const wallet = await lockWalletById(tx, ctx.tenantId, before.walletId);
  if (!wallet) return;
  // Re-read under the lock: a concurrent refund may have returned some.
  const o = await orderLoyaltyTx(tx, input.orderId);
  const rules = await getLoyaltyRulesTx(tx);
  const credit = o.creditSpentMinor - o.creditReturnedMinor;
  const points = o.pointsSpent - o.pointsReturned;
  const value = o.pointsValueSpentMinor - o.pointsValueReturnedMinor;
  const reverse = o.pointsEarned - o.pointsReversed;
  if (credit <= 0 && points <= 0 && reverse <= 0) return;
  const now = input.now ?? new Date();
  await appendEntries(tx, ctx, wallet.id, [
    { currency: "credit", entryType: "return", amount: Math.max(0, credit), orderId: input.orderId },
    {
      currency: "points", entryType: "return", amount: Math.max(0, points), valueMinor: Math.max(0, value), orderId: input.orderId,
      expiresAt: lotExpiry(o.pointsRedeemedAt ?? now, rules ?? { expiryMonths: 12 }),
    },
    { currency: "points", entryType: "reverse", amount: -Math.max(0, reverse), orderId: input.orderId, sourceEntryId: o.earnEntryId },
  ]);
  await recordAuditEvent(auditCtx(ctx), {
    action: "loyalty.returned", entityType: "order", entityId: input.orderId,
    summary: `${input.reason ? "Order returned" : "Order cancelled"}: ${minorToMoney(Math.max(0, credit))} credit and ${Math.max(0, points)} points given back, ${Math.max(0, reverse)} earned points reversed`
      + (input.reason ? ` — ${input.reason}` : ""),
    metadata: {
      walletId: wallet.id, credit: minorToMoney(Math.max(0, credit)), points: Math.max(0, points), pointsReversed: Math.max(0, reverse),
      ...(input.reason ? { reason: input.reason } : {}),
    },
    actorType: ctx.actorType,
  }, tx);
}

// ---------------------------------------------------------------------------
// Web orders: return what a cancelled or returned order spent (review #4)
// ---------------------------------------------------------------------------

export type WebOrderReturn = { credit: number; points: number; pointsValue: number; pointsToReverse: number };

/**
 * What "return credit/points to the customer" would give back for a web or
 * WhatsApp order, or null when it does not apply. This base has NO refund
 * path for web orders (the refund ceiling is the till's tenders, and a web
 * order has none), so a web order paid partly with a balance would otherwise
 * keep the customer's credit and points when the goods come back (spec §7).
 *
 * Applies to an order that is cancelled or rejected (normally already settled
 * by the transition — offered only if something is left) or completed (goods
 * returned), was not rung at a till (no tenders: a till sale refunds through
 * `issueRefund`), and has something left to give back.
 */
async function webOrderReturnTx(tx: Tx, orderId: string, lock: boolean): Promise<WebOrderReturn | null> {
  const query = tx.select({ id: orders.id, status: orders.status, channel: orders.channel }).from(orders).where(eq(orders.id, orderId)).limit(1);
  const [order] = lock ? await query.for("update") : await query;
  if (!order || order.channel === "pos") return null;
  if (order.status !== "completed" && order.status !== "cancelled" && order.status !== "rejected") return null;
  const [tender] = await tx.select({ id: orderPayments.id }).from(orderPayments).where(eq(orderPayments.orderId, orderId)).limit(1);
  if (tender) return null;
  const o = await orderLoyaltyTx(tx, orderId);
  if (!o.walletId) return null;
  const credit = Math.max(0, o.creditSpentMinor - o.creditReturnedMinor);
  const points = Math.max(0, o.pointsSpent - o.pointsReturned);
  const value = Math.max(0, o.pointsValueSpentMinor - o.pointsValueReturnedMinor);
  const reverse = Math.max(0, o.pointsEarned - o.pointsReversed);
  if (credit === 0 && points === 0) return null;
  return { credit: fromMinor(credit), points, pointsValue: fromMinor(value), pointsToReverse: reverse };
}

/** The dashboard order page's preview of the return (review #4). */
export async function previewWebOrderReturn(tenantId: string, orderId: string): Promise<WebOrderReturn | null> {
  return withTenant(tenantId, (tx) => webOrderReturnTx(tx, orderId, false));
}

/**
 * Gives a cancelled, rejected or returned web order's credit and points back
 * to the customer's wallet and reverses the points it earned — `return` and
 * `reverse` ledger entries linked to the order, audited `loyalty.returned`
 * with the reason. `loyalty:manage`. Lock order: order row, then the tenant
 * lock and the wallet (spec §4). Refused when nothing is left (no double return).
 */
export async function returnWebOrderLoyalty(actor: LoyaltyActor, orderId: string, reason: string, now = new Date()): Promise<WebOrderReturn> {
  if (!actor.permissions.includes("loyalty:manage")) throw new LoyaltyValidationError("you need the loyalty:manage permission");
  const why = reason?.trim();
  if (!why) throw new LoyaltyValidationError("a reason is required");
  const ctx: LoyaltyCtx = { tenantId: actor.tenantId, actorUserId: actor.actorUserId, actorType: "user", fingerprint: actor.fingerprint ?? emptyFingerprint() };
  return withTenant(actor.tenantId, async (tx) => {
    const due = await webOrderReturnTx(tx, orderId, true);
    if (!due) throw new LoyaltyValidationError("this order has no credit or points left to give back");
    await releaseOrderLoyaltyTx(tx, ctx, { orderId, now, reason: why });
    return due;
  });
}

// ---------------------------------------------------------------------------
// Refunds (spec §7)
// ---------------------------------------------------------------------------

export type RefundLoyaltyInput = {
  orderId: string;
  refundId: string;
  orderTotal: string;
  /** The order's phone as recorded (a walk-in till sale has none usable). */
  orderPhone: string;
  /** Entered on the refund when the sale has no phone and money goes to credit. */
  creditPhone?: string | null;
  refundedBeforeMinor: number;
  thisRefundMinor: number;
  storeCreditPaidMinor: number;
  pointsPaidMinor: number;
};

/**
 * The loyalty half of a refund, on the refund's transaction:
 *  - the share of the sale's credit/points tenders this refund must return
 *    (pro rata, cumulative) — refused unless the refund's `store_credit` /
 *    `points` payments carry it (points can never come back as cash);
 *  - the share of the points the sale earned, reversed;
 *  - any further `store_credit` money, issued to the customer's wallet.
 *
 * With no programme and a sale that touched no wallet this writes nothing and
 * a `store_credit` refund stays what it always was: a label on the refund.
 */
export async function settleRefundLoyaltyTx(tx: Tx, ctx: LoyaltyCtx, input: RefundLoyaltyInput): Promise<void> {
  const o = await orderLoyaltyTx(tx, input.orderId);
  const rules = await getLoyaltyRulesTx(tx);
  const totalMinor = toMinor(input.orderTotal);
  const share = o.walletId
    ? refundLoyaltyShare(
      { totalMinor, creditSpentMinor: o.creditSpentMinor, pointsSpent: o.pointsSpent, pointsValueSpentMinor: o.pointsValueSpentMinor },
      { refundedBeforeMinor: input.refundedBeforeMinor, creditReturnedMinor: o.creditReturnedMinor, pointsReturned: o.pointsReturned, pointsValueReturnedMinor: o.pointsValueReturnedMinor },
      input.thisRefundMinor,
    )
    : { creditMinor: 0, points: 0, pointsValueMinor: 0 };
  if (input.pointsPaidMinor !== share.pointsValueMinor || input.storeCreditPaidMinor < share.creditMinor) {
    throw new RefundLoyaltySplitError(minorToMoney(share.creditMinor), minorToMoney(share.pointsValueMinor));
  }
  const reverse = o.walletId && o.pointsEarned > 0
    ? cumulativeShare(o.pointsEarned, input.refundedBeforeMinor + input.thisRefundMinor, totalMinor) - o.pointsReversed
    : 0;
  const extraCredit = input.storeCreditPaidMinor - share.creditMinor;
  const issueCredit = extraCredit > 0 && Boolean(rules?.creditEnabled);
  if (share.creditMinor === 0 && share.points === 0 && reverse <= 0 && !issueCredit) return;

  let walletId = o.walletId;
  if (!walletId) {
    const wallet = await lockWallet(tx, ctx.tenantId, input.creditPhone || input.orderPhone, { create: true });
    if (!wallet) throw new LoyaltyUnavailableError("a refund to store credit needs the customer's phone");
    walletId = wallet.id;
  } else {
    await lockWalletById(tx, ctx.tenantId, walletId);
  }
  const now = new Date();
  await appendEntries(tx, ctx, walletId, [
    { currency: "credit", entryType: "return", amount: share.creditMinor, orderId: input.orderId, refundId: input.refundId },
    {
      currency: "points", entryType: "return", amount: share.points, valueMinor: share.pointsValueMinor, orderId: input.orderId, refundId: input.refundId,
      expiresAt: lotExpiry(o.pointsRedeemedAt ?? now, rules ?? { expiryMonths: 12 }),
    },
    { currency: "points", entryType: "reverse", amount: -Math.max(0, reverse), orderId: input.orderId, refundId: input.refundId, sourceEntryId: o.earnEntryId },
    { currency: "credit", entryType: "issue", amount: issueCredit ? extraCredit : 0, orderId: input.orderId, refundId: input.refundId },
  ]);
  await recordAuditEvent(auditCtx(ctx), {
    action: issueCredit ? "loyalty.credit_issued" : "loyalty.returned", entityType: "refund", entityId: input.refundId,
    summary: `Refund: ${minorToMoney(share.creditMinor)} credit and ${share.points} points given back`
      + (issueCredit ? `, ${minorToMoney(extraCredit)} issued as store credit` : "")
      + (reverse > 0 ? `, ${reverse} earned points reversed` : ""),
    metadata: {
      orderId: input.orderId, walletId,
      creditReturned: minorToMoney(share.creditMinor), pointsReturned: share.points, pointsValueReturned: minorToMoney(share.pointsValueMinor),
      creditIssued: minorToMoney(issueCredit ? extraCredit : 0), pointsReversed: Math.max(0, reverse),
    },
    actorType: ctx.actorType,
  }, tx);
}

/** What a sale must route back to loyalty on a refund of `refundAmount` — for the refund forms' prefill. */
export async function previewRefundLoyalty(tenantId: string, orderId: string, refundAmount: number): Promise<{ credit: number; pointsValue: number; hasWallet: boolean }> {
  return withTenant(tenantId, async (tx) => {
    const o = await orderLoyaltyTx(tx, orderId);
    if (!o.walletId) return { credit: 0, pointsValue: 0, hasWallet: false };
    const [order] = await tx.execute<{ total: string; refunded: string }>(sql`
      SELECT o.total, COALESCE((SELECT SUM(rp.amount) FROM refund_payments rp JOIN refunds r ON r.id = rp.refund_id WHERE r.order_id = o.id), 0) AS refunded
      FROM orders o WHERE o.id = ${orderId}`).then((r) => r.rows);
    if (!order) return { credit: 0, pointsValue: 0, hasWallet: true };
    const share = refundLoyaltyShare(
      { totalMinor: toMinor(order.total), creditSpentMinor: o.creditSpentMinor, pointsSpent: o.pointsSpent, pointsValueSpentMinor: o.pointsValueSpentMinor },
      { refundedBeforeMinor: toMinor(order.refunded), creditReturnedMinor: o.creditReturnedMinor, pointsReturned: o.pointsReturned, pointsValueReturnedMinor: o.pointsValueReturnedMinor },
      toMinor(refundAmount),
    );
    return { credit: fromMinor(share.creditMinor), pointsValue: fromMinor(share.pointsValueMinor), hasWallet: true };
  });
}

// ---------------------------------------------------------------------------
// Goodwill adjustments (spec §10)
// ---------------------------------------------------------------------------

export type AdjustInput = {
  phone: string;
  currency: LoyaltyCurrency;
  /** Signed. Credit in money, points whole. */
  amount: number;
  reason: string;
};

/**
 * A merchant's goodwill credit or correction — `loyalty:manage`, reason
 * required, audited. A debit never takes the balance below zero.
 */
export async function adjustLoyaltyBalance(actor: LoyaltyActor, input: AdjustInput, now = new Date()): Promise<WalletBalance> {
  if (!actor.permissions.includes("loyalty:manage")) throw new LoyaltyValidationError("you need the loyalty:manage permission");
  const reason = input.reason?.trim();
  if (!reason) throw new LoyaltyValidationError("a reason is required");
  if (!Number.isFinite(input.amount) || input.amount === 0) throw new LoyaltyValidationError("the amount must be a non-zero number");
  const amount = input.currency === "credit" ? toMinor(input.amount) : input.amount;
  if (input.currency === "points" && !Number.isInteger(amount)) throw new LoyaltyValidationError("points are whole numbers");
  const ctx: LoyaltyCtx = { tenantId: actor.tenantId, actorUserId: actor.actorUserId, actorType: "user", fingerprint: actor.fingerprint ?? emptyFingerprint() };
  return withTenant(actor.tenantId, async (tx) => {
    const rules = await getLoyaltyRulesTx(tx);
    const wallet = await lockWallet(tx, actor.tenantId, input.phone, { create: amount > 0 });
    if (!wallet) throw new LoyaltyValidationError(amount > 0 ? "enter a valid phone number" : "this phone has no balance");
    await settleExpiry(tx, ctx, wallet.id, now);
    const bal = await walletBalance(tx, wallet.id, now);
    const available = input.currency === "credit" ? bal.creditMinor : bal.points;
    if (amount < 0 && available + amount < 0) throw new LoyaltyValidationError("a deduction cannot take the balance below zero");
    await appendEntries(tx, ctx, wallet.id, [{
      currency: input.currency, entryType: "adjust", amount, reason,
      expiresAt: input.currency === "points" && amount > 0 ? lotExpiry(now, rules ?? { expiryMonths: 12 }) : null,
    }]);
    const shown = input.currency === "credit" ? minorToMoney(amount) : `${amount} points`;
    await recordAuditEvent(auditCtx(ctx), {
      action: "loyalty.adjusted", entityType: "loyalty_wallet", entityId: wallet.id,
      summary: `Balance adjusted by ${shown}: ${reason}`,
      metadata: { phone: wallet.phone, currency: input.currency, amount: input.currency === "credit" ? minorToMoney(amount) : amount, reason },
      actorType: "user",
    }, tx);
    return walletBalance(tx, wallet.id, now);
  });
}

// ---------------------------------------------------------------------------
// Dashboard reads (spec §9–§10)
// ---------------------------------------------------------------------------

export type WalletRow = { walletId: string; phone: string; credit: number; points: number; createdAt: Date };

export async function listWallets(tenantId: string, opts: { search?: string; limit?: number } = {}): Promise<WalletRow[]> {
  return withTenant(tenantId, async (tx) => {
    const digits = (opts.search ?? "").replace(/\D/g, "");
    const { rows } = await tx.execute<{ id: string; phone: string; created_at: Date; credit: string; points: string }>(sql`
      SELECT w.id, w.phone, w.created_at,
        COALESCE(SUM(l.amount) FILTER (WHERE l.currency = 'credit'), 0) AS credit,
        COALESCE(SUM(l.amount) FILTER (WHERE l.currency = 'points'), 0) AS points
      FROM loyalty_wallets w LEFT JOIN loyalty_ledger l ON l.wallet_id = w.id
      ${digits ? sql`WHERE w.phone_key LIKE ${"%" + digits.replace(/^0+/, "") + "%"}` : sql``}
      GROUP BY w.id ORDER BY w.created_at DESC LIMIT ${opts.limit ?? 100}`);
    return rows.map((r) => ({ walletId: r.id, phone: r.phone, credit: Number(r.credit), points: Number(r.points), createdAt: new Date(r.created_at) }));
  });
}

export async function getWalletLedger(tenantId: string, walletId: string): Promise<{ phone: string; entries: LoyaltyLedgerEntry[]; balance: WalletBalance } | null> {
  return withTenant(tenantId, async (tx) => {
    const [wallet] = await tx.select().from(loyaltyWallets).where(eq(loyaltyWallets.id, walletId)).limit(1);
    if (!wallet) return null;
    const entries = await tx.select().from(loyaltyLedger).where(eq(loyaltyLedger.walletId, walletId))
      .orderBy(desc(loyaltyLedger.createdAt), desc(loyaltyLedger.id)).limit(500);
    return { phone: wallet.phone, entries, balance: await walletBalance(tx, walletId, new Date()) };
  });
}

/** The loyalty tenders an order was paid with, net of what was given back — for receipts and order pages. */
export async function getOrderLoyalty(tenantId: string, orderId: string) {
  return withTenant(tenantId, (tx) => orderLoyaltyTx(tx, orderId));
}

/** Ids of orders that spent from a wallet (exists so an order page can say "paid by credit" cheaply). */
export async function ordersWithLoyaltySpend(tenantId: string, orderIds: string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.selectDistinct({ orderId: loyaltyLedger.orderId }).from(loyaltyLedger)
      .where(and(eq(loyaltyLedger.entryType, "redeem"), isNotNull(loyaltyLedger.orderId), sql`${loyaltyLedger.orderId} = ANY(${orderIds})`));
    return new Set(rows.map((r) => r.orderId!));
  });
}

// ---------------------------------------------------------------------------
// Reports (spec §9)
// ---------------------------------------------------------------------------

export type LoyaltyReport = {
  /**
   * The liability today: Σ of every wallet's balance that is ABOVE zero —
   * points net of lots already past their date even if the sweep has not
   * written their expiry yet (review #6).
   */
  outstandingCredit: number;
  outstandingPoints: number;
  /** `outstandingPoints` at today's point value. */
  outstandingPointsValue: number;
  /**
   * What wallets below zero owe (a replayed till sale may debit past zero,
   * a refund may reverse points already spent) — reported on its own, never
   * netted against the liability (review #6). Positive numbers.
   */
  negativeCredit: number;
  negativePoints: number;
  negativeWallets: number;
  /** Movements in [from, to). Credit in money; points whole (redeemed points also as their money value). */
  period: {
    creditIssued: number; creditRedeemed: number; creditReturned: number; creditAdjusted: number;
    pointsEarned: number; pointsRedeemed: number; pointsRedeemedValue: number; pointsReturned: number;
    pointsReversed: number; pointsExpired: number; pointsAdjusted: number;
  };
};

/**
 * Outstanding store credit and points (the merchant's liability) and what was
 * issued and redeemed in a period — the loyalty report (spec §9).
 */
export async function getLoyaltyReport(tenantId: string, range: { from: Date; to: Date }): Promise<LoyaltyReport> {
  return withTenant(tenantId, async (tx) => {
    const rules = await getLoyaltyRulesTx(tx);
    const now = new Date();
    const { rows: perWallet } = await tx.execute<{ wallet_id: string; currency: string; total: string }>(sql`
      SELECT wallet_id, currency, COALESCE(SUM(amount), 0) AS total FROM loyalty_ledger GROUP BY wallet_id, currency`);
    // Points whose lots are past their date but not swept yet are not owed.
    const expiring = new Map<string, number>();
    for (const id of await walletsWithDueLots(tx, now)) expiring.set(id, (await walletBalance(tx, id, now)).pointsExpiring);
    let creditOwed = 0; let creditNegative = 0; let pointsOwed = 0; let pointsNegative = 0;
    const negativeWallets = new Set<string>();
    for (const r of perWallet) {
      if (r.currency === "credit") {
        const minor = toMinor(r.total);
        if (minor >= 0) creditOwed += minor; else { creditNegative -= minor; negativeWallets.add(r.wallet_id); }
      } else {
        const net = Number(r.total) - (expiring.get(r.wallet_id) ?? 0);
        if (net >= 0) pointsOwed += net; else { pointsNegative -= net; negativeWallets.add(r.wallet_id); }
      }
    }
    const { rows: moves } = await tx.execute<{ currency: string; entry_type: string; total: string; value: string }>(sql`
      SELECT currency, entry_type, COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(value_amount), 0) AS value
      FROM loyalty_ledger WHERE created_at >= ${range.from} AND created_at < ${range.to}
      GROUP BY currency, entry_type`);
    const move = (c: string, t: string) => moves.find((r) => r.currency === c && r.entry_type === t);
    const amt = (c: string, t: string) => Number(move(c, t)?.total ?? 0);
    // Debits are stored negative; the report shows them as positive amounts (never -0).
    const out = (c: string, t: string) => (amt(c, t) === 0 ? 0 : -amt(c, t));
    return {
      outstandingCredit: fromMinor(creditOwed),
      outstandingPoints: pointsOwed,
      outstandingPointsValue: fromMinor(pointsOwed * toMinor(rules?.pointValue ?? "0")),
      negativeCredit: fromMinor(creditNegative),
      negativePoints: pointsNegative,
      negativeWallets: negativeWallets.size,
      period: {
        creditIssued: amt("credit", "issue"),
        creditRedeemed: out("credit", "redeem"),
        creditReturned: amt("credit", "return"),
        creditAdjusted: amt("credit", "adjust"),
        pointsEarned: amt("points", "earn"),
        pointsRedeemed: out("points", "redeem"),
        pointsRedeemedValue: Number(move("points", "redeem")?.value ?? 0),
        pointsReturned: amt("points", "return"),
        pointsReversed: out("points", "reverse"),
        pointsExpired: out("points", "expire"),
        pointsAdjusted: amt("points", "adjust"),
      },
    };
  });
}
