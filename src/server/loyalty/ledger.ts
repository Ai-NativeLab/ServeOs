import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import type { AuditActorType } from "@/server/audit/canonical";
import { phoneKey, normalizePhone } from "@/lib/phone";
import { addMonths, minorToMoney, pointsToExpire, toMinor, type LoyaltyRules } from "@/lib/loyalty";
import { loyaltyClaims, loyaltyLedger, loyaltyWallets, type LoyaltyWallet } from "./schema";

/**
 * The wallet primitives every loyalty path shares (spec §3–§4). Everything
 * here runs on the CALLER's transaction, so a balance change commits or rolls
 * back with the order, refund or transition that caused it.
 */

export type LoyaltyCtx = {
  tenantId: string;
  branchId?: string | null;
  actorUserId: string | null;
  actorType: AuditActorType;
  fingerprint: AuditFingerprint;
};

/**
 * A phone's wallet key, or null for something that is not a usable number —
 * the till's walk-in sentinel ("000000000") reduces to nothing, and a key
 * shorter than a national number identifies nobody.
 */
export function walletKey(phone: string | null | undefined): string | null {
  const key = phoneKey(phone);
  return key.length >= 8 ? key : null;
}

/**
 * The loyalty lock: the tenant's transaction-scoped advisory lock (spec §4).
 *
 * Every write to a wallet's ledger or holds takes it first, so two writers in
 * one tenant serialise here. It is the same lock every audit event takes
 * (`recordAuditEvent`) and order placement takes, so taking it BEFORE any
 * loyalty row keeps one lock order on every path: order row (refunds,
 * transitions — locked by their caller), then this, then loyalty rows. A
 * path that touched a loyalty row and then audited would otherwise wait on
 * this lock while a placement holding it waited on the row. Re-entrant
 * within a transaction.
 */
export async function lockTenantLoyalty(tx: Tx, tenantId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${tenantId})::bigint)`);
}

/**
 * Takes the loyalty lock — creating the wallet first when `create` — and
 * returns the wallet, or null when there is none (or no usable phone).
 *
 * No row lock on the wallet (review #9): every path that writes a wallet's
 * ledger or holds goes through here or `lockWalletById`, both of which take
 * the tenant's loyalty lock first, so a `FOR UPDATE` on the wallet row could
 * never be contended and was removed.
 */
export async function lockWallet(tx: Tx, tenantId: string, phone: string | null | undefined, opts: { create: boolean }): Promise<LoyaltyWallet | null> {
  const key = walletKey(phone);
  if (!key) return null;
  await lockTenantLoyalty(tx, tenantId);
  if (opts.create) {
    await tx.insert(loyaltyWallets).values({ tenantId, phoneKey: key, phone: normalizePhone(phone ?? "") })
      .onConflictDoNothing({ target: [loyaltyWallets.tenantId, loyaltyWallets.phoneKey] });
  }
  const [wallet] = await tx.select().from(loyaltyWallets).where(eq(loyaltyWallets.phoneKey, key)).limit(1);
  return wallet ?? null;
}

/** As `lockWallet`, for a wallet already known by id (a refund or cancel finds it on the order's entries). */
export async function lockWalletById(tx: Tx, tenantId: string, walletId: string): Promise<LoyaltyWallet | null> {
  await lockTenantLoyalty(tx, tenantId);
  const [wallet] = await tx.select().from(loyaltyWallets).where(eq(loyaltyWallets.id, walletId)).limit(1);
  return wallet ?? null;
}

export async function findWallet(tx: Tx, phone: string | null | undefined): Promise<LoyaltyWallet | null> {
  const key = walletKey(phone);
  if (!key) return null;
  const [wallet] = await tx.select().from(loyaltyWallets).where(eq(loyaltyWallets.phoneKey, key)).limit(1);
  return wallet ?? null;
}

export type WalletBalance = {
  /** Spendable: the ledger sum less what tills hold (and less points past their expiry). */
  creditMinor: number;
  points: number;
  heldCreditMinor: number;
  heldPoints: number;
  /** Points whose lots have expired but whose `expire` entries are not written yet. */
  pointsExpiring: number;
  nextExpiry: { at: Date; points: number } | null;
};

async function pointsEntries(tx: Tx, walletId: string) {
  const rows = await tx.select({
    id: loyaltyLedger.id, entryType: loyaltyLedger.entryType, amount: loyaltyLedger.amount,
    createdAt: loyaltyLedger.createdAt, expiresAt: loyaltyLedger.expiresAt, sourceEntryId: loyaltyLedger.sourceEntryId,
  }).from(loyaltyLedger)
    .where(and(eq(loyaltyLedger.walletId, walletId), eq(loyaltyLedger.currency, "points")))
    .orderBy(asc(loyaltyLedger.createdAt), asc(loyaltyLedger.id));
  return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
}

/** What tills hold on the wallet right now (unredeemed, unreleased claims). */
async function held(tx: Tx, walletId: string): Promise<{ creditMinor: number; points: number }> {
  const [row] = await tx.select({
    credit: sql<string>`COALESCE(SUM(${loyaltyClaims.creditAmount}), 0)`,
    points: sql<string>`COALESCE(SUM(${loyaltyClaims.points}), 0)`,
  }).from(loyaltyClaims).where(and(eq(loyaltyClaims.walletId, walletId), isNull(loyaltyClaims.redeemedAt), isNull(loyaltyClaims.releasedAt)));
  return { creditMinor: toMinor(row?.credit ?? 0), points: Number(row?.points ?? 0) };
}

/**
 * The wallet's balances as of `now`. Read-only: points whose lots have expired
 * are left out of the spendable figure but nothing is written (`settleExpiry`
 * writes them, under the lock, before a spend).
 */
export async function walletBalance(tx: Tx, walletId: string, now: Date): Promise<WalletBalance> {
  const [credit] = await tx.select({ sum: sql<string>`COALESCE(SUM(${loyaltyLedger.amount}), 0)` })
    .from(loyaltyLedger).where(and(eq(loyaltyLedger.walletId, walletId), eq(loyaltyLedger.currency, "credit")));
  const entries = await pointsEntries(tx, walletId);
  const holds = await held(tx, walletId);
  const pointsSum = entries.reduce((s, e) => s + e.amount, 0);
  const expiring = pointsToExpire(entries, holds.points, now).reduce((s, x) => s + x.points, 0);
  // The soonest lot that will expire with something left in it.
  let nextExpiry: WalletBalance["nextExpiry"] = null;
  const future = entries.filter((e) => e.amount > 0 && e.expiresAt && e.expiresAt.getTime() > now.getTime())
    .map((e) => e.expiresAt!.getTime()).sort((a, b) => a - b);
  for (const at of future) {
    const due = pointsToExpire(entries, holds.points, new Date(at)).reduce((s, x) => s + x.points, 0) - expiring;
    if (due > 0) { nextExpiry = { at: new Date(at), points: due }; break; }
  }
  return {
    creditMinor: toMinor(credit?.sum ?? 0) - holds.creditMinor,
    points: pointsSum - expiring - holds.points,
    heldCreditMinor: holds.creditMinor,
    heldPoints: holds.points,
    pointsExpiring: expiring,
    nextExpiry,
  };
}

/**
 * Writes an `expire` entry for every lot past its date with points left in it
 * (spec §1) — on the caller's transaction, under the wallet lock the caller
 * holds. Idempotent: a lot's earlier expiries are netted off.
 */
export async function settleExpiry(tx: Tx, ctx: LoyaltyCtx, walletId: string, now: Date): Promise<number> {
  const entries = await pointsEntries(tx, walletId);
  const holds = await held(tx, walletId);
  const due = pointsToExpire(entries, holds.points, now);
  if (due.length === 0) return 0;
  await tx.insert(loyaltyLedger).values(due.map((d) => ({
    tenantId: ctx.tenantId, walletId, currency: "points" as const, entryType: "expire" as const,
    amount: String(-d.points), sourceEntryId: d.lotId, createdAt: now,
  })));
  const total = due.reduce((s, d) => s + d.points, 0);
  await recordAuditEvent(
    { tenantId: ctx.tenantId, branchId: ctx.branchId ?? null, actorUserId: ctx.actorUserId, fingerprint: ctx.fingerprint },
    {
      action: "loyalty.expired", entityType: "loyalty_wallet", entityId: walletId,
      summary: `${total} points expired`,
      metadata: { points: total, lots: due },
      actorType: ctx.actorType,
    },
    tx,
  );
  return total;
}

export type NewEntry = {
  currency: "credit" | "points";
  entryType: "issue" | "earn" | "redeem" | "return" | "reverse" | "adjust";
  /** Signed: minor units for credit, whole points for points. */
  amount: number;
  valueMinor?: number;
  expiresAt?: Date | null;
  orderId?: string | null;
  refundId?: string | null;
  claimId?: string | null;
  reason?: string | null;
  /** A reversal: the lot it takes back (consumed before any other, review #5). */
  sourceEntryId?: string | null;
};

/** Appends entries to a LOCKED wallet. Callers audit; this only writes. */
export async function appendEntries(tx: Tx, ctx: LoyaltyCtx, walletId: string, entries: NewEntry[]): Promise<void> {
  const rows = entries.filter((e) => e.amount !== 0).map((e) => ({
    tenantId: ctx.tenantId, walletId, currency: e.currency, entryType: e.entryType,
    amount: e.currency === "credit" ? minorToMoney(e.amount) : String(e.amount),
    valueAmount: e.valueMinor !== undefined ? minorToMoney(e.valueMinor) : null,
    expiresAt: e.expiresAt ?? null,
    orderId: e.orderId ?? null, refundId: e.refundId ?? null, claimId: e.claimId ?? null, sourceEntryId: e.sourceEntryId ?? null,
    actorUserId: ctx.actorUserId, reason: e.reason ?? null,
  }));
  if (rows.length > 0) await tx.insert(loyaltyLedger).values(rows);
}

/** When points credited at `at` stop being spendable under `rules`. */
export function lotExpiry(at: Date, rules: Pick<LoyaltyRules, "expiryMonths">): Date {
  return addMonths(at, rules.expiryMonths);
}

export type OrderLoyalty = {
  walletId: string | null;
  creditSpentMinor: number;
  creditReturnedMinor: number;
  pointsSpent: number;
  pointsValueSpentMinor: number;
  pointsReturned: number;
  pointsValueReturnedMinor: number;
  pointsEarned: number;
  pointsReversed: number;
  /** When the points spend was written — a returned lot expires one period after it. */
  pointsRedeemedAt: Date | null;
  /** The order's own `earn` lot — a reversal names it so it is consumed first (review #5). */
  earnEntryId: string | null;
};

/** What an order spent, earned and has been given back, from its ledger entries. */
export async function orderLoyaltyTx(tx: Tx, orderId: string): Promise<OrderLoyalty> {
  const rows = await tx.select().from(loyaltyLedger).where(eq(loyaltyLedger.orderId, orderId));
  const out: OrderLoyalty = {
    walletId: rows[0]?.walletId ?? null,
    creditSpentMinor: 0, creditReturnedMinor: 0, pointsSpent: 0, pointsValueSpentMinor: 0,
    pointsReturned: 0, pointsValueReturnedMinor: 0, pointsEarned: 0, pointsReversed: 0, pointsRedeemedAt: null, earnEntryId: null,
  };
  for (const r of rows) {
    const amt = r.currency === "credit" ? toMinor(r.amount) : Number(r.amount);
    const value = r.valueAmount !== null ? toMinor(r.valueAmount) : 0;
    if (r.currency === "credit") {
      if (r.entryType === "redeem") out.creditSpentMinor -= amt;
      else if (r.entryType === "return") out.creditReturnedMinor += amt;
    } else {
      if (r.entryType === "redeem") { out.pointsSpent -= amt; out.pointsValueSpentMinor += value; out.pointsRedeemedAt = r.createdAt; }
      else if (r.entryType === "return") { out.pointsReturned += amt; out.pointsValueReturnedMinor += value; }
      else if (r.entryType === "earn") { out.pointsEarned += amt; out.earnEntryId = r.id; }
      else if (r.entryType === "reverse") out.pointsReversed -= amt;
    }
  }
  return out;
}

export function hasOrderLoyalty(o: OrderLoyalty): boolean {
  return o.walletId !== null;
}
