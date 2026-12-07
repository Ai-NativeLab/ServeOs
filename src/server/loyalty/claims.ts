import { and, desc, eq, isNull, lt, sql, type Column } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { tenants } from "@/server/tenancy/schema";
import { customers } from "@/server/customers/schema";
import { orders } from "@/server/ordering/schema";
import { phoneKey } from "@/lib/phone";
import { DEFAULT_LOYALTY_RULES, minorToMoney, toMinor, type LoyaltyRules } from "@/lib/loyalty";
import { notify } from "@/server/notifications/service";
import { loyaltyClaims } from "./schema";
import { getLoyaltyRulesTx, isProgrammeOn } from "./program";
import { appendEntries, findWallet, lockWallet, lockWalletById, settleExpiry, walletBalance, walletKey, type LoyaltyCtx } from "./ledger";
import { LoyaltyBalanceChangedError, LoyaltyUnavailableError, LoyaltyValidationError } from "./errors";

/** The till and the cashier behind it (a POS cashier context). */
export type TillContext = {
  tenantId: string;
  branchId: string;
  deviceId: string;
  cashierUserId: string;
  fingerprint: AuditFingerprint;
};

const tillCtx = (ctx: TillContext): LoyaltyCtx => ({
  tenantId: ctx.tenantId, branchId: ctx.branchId, actorUserId: ctx.cashierUserId, actorType: "user", fingerprint: ctx.fingerprint,
});
const auditOf = (ctx: TillContext) => ({ tenantId: ctx.tenantId, branchId: ctx.branchId, actorUserId: ctx.cashierUserId, fingerprint: ctx.fingerprint });

export type TillLookup = {
  rules: LoyaltyRules;
  phone: string;
  /** The registered account's name for this number, else the latest order's. */
  name: string | null;
  creditMinor: number;
  points: number;
};

/**
 * The till's "look up a customer by phone" (spec §6). Read-only. Null when the
 * store runs no programme or the number is not a usable phone.
 */
export async function lookupForTill(tenantId: string, phone: string, now = new Date()): Promise<TillLookup | null> {
  if (!walletKey(phone)) return null;
  return withTenant(tenantId, async (tx) => {
    const rules = await getLoyaltyRulesTx(tx);
    if (!isProgrammeOn(rules)) return null;
    const key = phoneKey(phone);
    const wallet = await findWallet(tx, phone);
    const bal = wallet ? await walletBalance(tx, wallet.id, now) : null;
    const [account] = await tx.select({ name: customers.name }).from(customers)
      .where(eqPhoneKey(customers.phone, key)).limit(1);
    let name: string | null = account?.name ?? null;
    if (!name) {
      const [last] = await tx.select({ name: orders.customerName }).from(orders)
        .where(eqPhoneKey(orders.customerPhone, key)).orderBy(desc(orders.placedAt)).limit(1);
      name = last && last.name !== "Walk-in" ? last.name : null;
    }
    return {
      rules, phone, name,
      creditMinor: rules.creditEnabled ? Math.max(0, bal?.creditMinor ?? 0) : 0,
      points: rules.pointsEnabled ? Math.max(0, bal?.points ?? 0) : 0,
    };
  });
}

function eqPhoneKey(col: Column, key: string) {
  return sql`customer_phone_key(${col}) = ${key}`;
}

export type ClaimRequest = {
  phone: string;
  /** Money of store credit to hold. */
  credit: number;
  /** Whole points to hold. */
  points: number;
  /** The ticket's total, for the points share cap. */
  ticketTotal: number;
};

export type ClaimResult = { claimId: string; credit: number; points: number; pointsValue: number };

/**
 * The online till's "use the balance" (spec §6). Every till sale is replayed
 * and a replay is never refused, so a balance can only be protected BEFORE
 * the sale: under the wallet lock this checks the amounts against what is
 * spendable (ledger less other tills' holds) and the programme's rules, and
 * holds them. The hold has no time limit; the sale redeems it or the till
 * releases it.
 */
export async function claimLoyalty(ctx: TillContext, req: ClaimRequest, now = new Date()): Promise<ClaimResult> {
  const creditMinor = toMinor(req.credit);
  const points = req.points;
  if (!Number.isFinite(req.credit) || creditMinor < 0 || !Number.isInteger(points) || points < 0 || (creditMinor === 0 && points === 0)) {
    throw new LoyaltyValidationError("nothing to claim");
  }
  if (!Number.isFinite(req.ticketTotal) || req.ticketTotal <= 0) throw new LoyaltyValidationError("the ticket has no total");
  const totalMinor = toMinor(req.ticketTotal);
  return withTenant(ctx.tenantId, async (tx) => {
    const rules = await getLoyaltyRulesTx(tx);
    if (!isProgrammeOn(rules)) throw new LoyaltyUnavailableError("no programme");
    if (creditMinor > 0 && !rules.creditEnabled) throw new LoyaltyUnavailableError("store credit is off");
    if (points > 0 && !rules.pointsEnabled) throw new LoyaltyUnavailableError("points are off");
    const wallet = await lockWallet(tx, ctx.tenantId, req.phone, { create: false });
    if (!wallet) throw new LoyaltyBalanceChangedError();
    await settleExpiry(tx, tillCtx(ctx), wallet.id, now);
    const bal = await walletBalance(tx, wallet.id, now);
    const value = points * toMinor(rules.pointValue);
    if (points > 0) {
      if (points < rules.minRedeemPoints) throw new LoyaltyValidationError(`at least ${rules.minRedeemPoints} points`);
      if (value > Math.floor((totalMinor * rules.maxRedeemPercent) / 100)) throw new LoyaltyValidationError(`points can pay up to ${rules.maxRedeemPercent}% of a ticket`);
    }
    if (creditMinor + value > totalMinor) throw new LoyaltyValidationError("more than the ticket total");
    if (creditMinor > bal.creditMinor || points > bal.points) throw new LoyaltyBalanceChangedError();
    const [claim] = await tx.insert(loyaltyClaims).values({
      tenantId: ctx.tenantId, walletId: wallet.id, deviceId: ctx.deviceId, cashierUserId: ctx.cashierUserId,
      creditAmount: minorToMoney(creditMinor), points, pointsValue: minorToMoney(value),
    }).returning({ id: loyaltyClaims.id });
    await recordAuditEvent(auditOf(ctx), {
      action: "loyalty.claimed", entityType: "loyalty_wallet", entityId: wallet.id,
      summary: `Till held ${minorToMoney(creditMinor)} credit and ${points} points for a sale`,
      metadata: { claimId: claim.id, deviceId: ctx.deviceId, credit: minorToMoney(creditMinor), points, pointsValue: minorToMoney(value) },
      actorType: "user",
    }, tx);
    return { claimId: claim.id, credit: creditMinor / 100, points, pointsValue: value / 100 };
  });
}

/** The cashier removed the balance or cleared the ticket: the hold goes. Only the holding device, once. */
export async function releaseLoyaltyClaim(ctx: TillContext, claimId: string): Promise<boolean> {
  return withTenant(ctx.tenantId, async (tx) => {
    const [claim] = await tx.select().from(loyaltyClaims).where(eq(loyaltyClaims.id, claimId)).limit(1);
    if (!claim || claim.deviceId !== ctx.deviceId) return false;
    await lockWalletById(tx, ctx.tenantId, claim.walletId);
    const released = await tx.update(loyaltyClaims).set({ releasedAt: new Date() })
      .where(and(eq(loyaltyClaims.id, claimId), isNull(loyaltyClaims.redeemedAt), isNull(loyaltyClaims.releasedAt)))
      .returning({ id: loyaltyClaims.id });
    if (released.length === 0) return false;
    await recordAuditEvent(auditOf(ctx), {
      action: "loyalty.claim_released", entityType: "loyalty_wallet", entityId: claim.walletId,
      summary: "Till released a held balance",
      metadata: { claimId, deviceId: ctx.deviceId, reason: "released_by_till" },
      actorType: "user",
    }, tx);
    return true;
  });
}

export type SaleLoyaltyInput = {
  orderId: string;
  orderNumber: number;
  /** The phone the sale names (earns and, with no usable hold, is debited). */
  phone: string | null;
  claimId: string | null;
  creditTenderedMinor: number;
  pointsTenderedMinor: number;
  /** The server's own total of the sale — the points share cap is checked against it, never the till's. */
  saleTotalMinor: number;
  replay: boolean;
};

/** Why a replayed balance tender was not covered by a hold (review #1). One alert per cause per day. */
export type TenderAnomalyCause =
  | "no_wallet" | "no_claim" | "claim_released" | "claim_redeemed" | "claim_other_device" | "claim_unverified"
  | "over_hold" | "points_over_cap";

type ClaimState = "missing" | "held" | "released" | "redeemed" | "other_device" | "unverified";

/**
 * Spends a till sale's loyalty tenders, on the sale's transaction (spec §6).
 *
 * LIVE (an online till posting the sale directly): the tenders must equal the
 * claim the till holds, or the sale is refused.
 *
 * REPLAY — which is how EVERY till sale arrives (the outbox): the sale already
 * happened, so it is never refused, and the wallet is debited exactly what the
 * receipt says was TENDERED — never the held amount, or a receipt showing 500
 * in credit could leave a ledger showing 1.00 and a refund paying 499 out as
 * cash. The hold only decides whether that debit was reserved:
 *   - covered — a hold this device took on this wallet, unspent, unreleased,
 *     verified when it needed a code, at least as large as each tender, and
 *     points within the programme's share of the SERVER's total: `loyalty.redeemed`;
 *   - anything else is still debited (to the claim's wallet, else the phone's;
 *     the balance may go below zero) and recorded as `loyalty.tender_anomaly`
 *     with the figures, and the owner is alerted once per cause per day. A
 *     tender with neither a phone nor a claim debits nobody — the anomaly is
 *     the record.
 * Refund shares are computed from these ledger entries, i.e. from what was
 * actually debited.
 */
export async function redeemSaleLoyaltyTx(tx: Tx, ctx: TillContext, input: SaleLoyaltyInput): Promise<void> {
  if (input.creditTenderedMinor === 0 && input.pointsTenderedMinor === 0) return;
  const lctx = tillCtx(ctx);
  const rules = await getLoyaltyRulesTx(tx);
  const claim = input.claimId
    ? (await tx.select().from(loyaltyClaims).where(eq(loyaltyClaims.id, input.claimId)).limit(1))[0]
    : undefined;
  const state: ClaimState = !claim ? "missing"
    : claim.deviceId !== ctx.deviceId ? "other_device"
    : claim.redeemedAt ? "redeemed"
    : claim.releasedAt ? "released"
    : "held";

  if (!input.replay) {
    if (state !== "held") throw new LoyaltyValidationError("a balance can only be used through the till's claim");
    if (toMinor(claim!.creditAmount) !== input.creditTenderedMinor || toMinor(claim!.pointsValue) !== input.pointsTenderedMinor) {
      throw new LoyaltyValidationError("the balance tenders must equal what the till held");
    }
  }

  // Whose balance paid: the hold's wallet, else the phone's.
  const wallet = claim && (state === "held" || !input.phone)
    ? await lockWalletById(tx, ctx.tenantId, claim.walletId)
    : input.phone ? await lockWallet(tx, ctx.tenantId, input.phone, { create: true }) : null;
  const held = state === "held" && claim && wallet && claim.walletId === wallet.id ? claim : null;

  // Points tendered → points debited, at the hold's rate when there is one.
  const pointValueMinor = held && held.points > 0
    ? toMinor(held.pointsValue) / held.points
    : toMinor(rules?.pointValue ?? DEFAULT_LOYALTY_RULES.pointValue) || 1;
  const points = Math.ceil(input.pointsTenderedMinor / pointValueMinor - 1e-9);
  const credit = input.creditTenderedMinor;
  const heldCredit = held ? toMinor(held.creditAmount) : 0;
  const heldPoints = held ? held.points : 0;
  const capMinor = Math.floor((input.saleTotalMinor * (rules?.maxRedeemPercent ?? DEFAULT_LOYALTY_RULES.maxRedeemPercent)) / 100);

  const causes: TenderAnomalyCause[] = [];
  if (!wallet) causes.push("no_wallet");
  else if (state === "missing") causes.push("no_claim");
  else if (state === "released") causes.push("claim_released");
  else if (state === "redeemed") causes.push("claim_redeemed");
  else if (state === "other_device") causes.push("claim_other_device");
  else if (!held) causes.push("no_claim");
  else if (credit > heldCredit || points > heldPoints) causes.push("over_hold");
  if (input.pointsTenderedMinor > 0 && input.pointsTenderedMinor > capMinor) causes.push("points_over_cap");

  if (held) {
    await tx.update(loyaltyClaims).set({ redeemedAt: new Date(), redeemedOrderId: input.orderId })
      .where(eq(loyaltyClaims.id, held.id));
  }
  if (wallet) {
    await appendEntries(tx, lctx, wallet.id, [
      { currency: "credit", entryType: "redeem", amount: -credit, orderId: input.orderId, claimId: input.claimId },
      { currency: "points", entryType: "redeem", amount: -points, valueMinor: input.pointsTenderedMinor, orderId: input.orderId, claimId: input.claimId },
    ]);
  }

  const figures = {
    walletId: wallet?.id ?? null, claimId: input.claimId, claimState: state,
    tenderedCredit: minorToMoney(credit), tenderedPointsValue: minorToMoney(input.pointsTenderedMinor),
    debitedCredit: minorToMoney(wallet ? credit : 0), debitedPoints: wallet ? points : 0,
    heldCredit: minorToMoney(heldCredit), heldPoints, heldPointsValue: minorToMoney(held ? toMinor(held.pointsValue) : 0),
    saleTotal: minorToMoney(input.saleTotalMinor), pointsCap: minorToMoney(capMinor),
  };
  if (causes.length === 0) {
    await recordAuditEvent(auditOf(ctx), {
      action: "loyalty.redeemed", entityType: "order", entityId: input.orderId,
      summary: `Till sale #${input.orderNumber} paid ${minorToMoney(credit)} with store credit and ${points} points`,
      metadata: { ...figures, credit: minorToMoney(credit), points, pointsValue: minorToMoney(input.pointsTenderedMinor) },
      actorType: "user",
    }, tx);
    return;
  }
  const summary = wallet
    ? `Till sale #${input.orderNumber} tendered ${minorToMoney(credit)} credit and ${minorToMoney(input.pointsTenderedMinor)} in points beyond what the till held (${causes.join(", ")}); the wallet was debited the tendered amounts`
    : `Till sale #${input.orderNumber} tendered ${minorToMoney(credit)} credit and ${minorToMoney(input.pointsTenderedMinor)} in points with no phone and no hold; no balance was debited`;
  await recordAuditEvent(auditOf(ctx), {
    action: "loyalty.tender_anomaly", entityType: "order", entityId: input.orderId,
    summary, metadata: { ...figures, causes }, actorType: "user",
  }, tx);
  for (const cause of causes) await alertOwnerOncePerDay(tx, ctx.tenantId, cause, input.orderId, summary);
}

/**
 * One in-app alert to the owner per anomaly cause per store day (the store's
 * timezone). Runs after the audit event, so the tenant advisory lock it took
 * serialises two replays racing to be the first of the day.
 */
async function alertOwnerOncePerDay(tx: Tx, tenantId: string, cause: TenderAnomalyCause, orderId: string, summary: string): Promise<void> {
  const { rows } = await tx.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n
    FROM notifications n JOIN tenants t ON t.id = n.tenant_id
    WHERE n.tenant_id = ${tenantId} AND n.entity_type = ${ANOMALY_ENTITY} AND n.entity_id = ${cause}
      AND (n.created_at AT TIME ZONE t.timezone)::date = (now() AT TIME ZONE t.timezone)::date`);
  if (Number(rows[0]?.n ?? 0) > 0) return;
  await notify({ tenantId }, {
    type: "system_alert", severity: "warning",
    title: "A till sale used a balance it had not reserved",
    body: `${summary}. Order ${orderId}. Further sales with this cause today are in the audit log (loyalty.tender_anomaly).`,
    entityType: ANOMALY_ENTITY, entityId: cause,
    targets: [{ role: "owner" }], channels: ["in_app"],
  }, tx);
}

const ANOMALY_ENTITY = "loyalty_tender_anomaly";

/**
 * Releases holds no sale redeemed within `olderThanMs` (a crashed till) —
 * the daily sweep (spec §6). A sale replaying one later is still recorded
 * (`loyalty.tender_anomaly`, cause `claim_released`).
 */
export async function releaseStaleLoyaltyClaims(now = new Date(), olderThanMs = 24 * 3_600_000): Promise<number> {
  const all = await db.select({ id: tenants.id }).from(tenants);
  let total = 0;
  for (const t of all) {
    total += await withTenant(t.id, async (tx) => {
      const stale = await tx.update(loyaltyClaims).set({ releasedAt: now })
        .where(and(isNull(loyaltyClaims.redeemedAt), isNull(loyaltyClaims.releasedAt), lt(loyaltyClaims.createdAt, new Date(now.getTime() - olderThanMs))))
        .returning();
      for (const c of stale) {
        await recordAuditEvent({ tenantId: t.id, actorUserId: null, fingerprint: emptyFingerprint() }, {
          action: "loyalty.claim_released", entityType: "loyalty_wallet", entityId: c.walletId,
          summary: "A till's hold on a balance lapsed after 24 hours with no sale",
          metadata: { claimId: c.id, deviceId: c.deviceId, reason: "stale" },
          actorType: "system",
        }, tx);
      }
      return stale.length;
    });
  }
  return total;
}
