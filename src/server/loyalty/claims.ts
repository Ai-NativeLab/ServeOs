import { and, desc, eq, isNull, lt, or, sql, type Column } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { tenants } from "@/server/tenancy/schema";
import { customers } from "@/server/customers/schema";
import { orders } from "@/server/ordering/schema";
import { phoneKey, toWhatsappId, type CountryCode } from "@/lib/phone";
import {
  configuredOtpChannel, generateOtpCode, hashOtpCode, verifyOtpCode, OTP_MAX_ATTEMPTS, OTP_TTL_MS, WhatsAppOtpProvider, type OtpProvider,
} from "@/server/auth/otp";
import { CloudApiProvider } from "@/server/whatsapp/cloud-api-provider";
import { whatsappAccounts } from "@/server/whatsapp/schema";
import { DEFAULT_LOYALTY_RULES, maskName, minorToMoney, toMinor, type LoyaltyRules } from "@/lib/loyalty";
import { notify } from "@/server/notifications/service";
import { loyaltyClaims } from "./schema";
import { getLoyaltyRulesTx, isProgrammeOn } from "./program";
import { appendEntries, findWallet, lockTenantLoyalty, lockWallet, lockWalletById, settleExpiry, walletBalance, walletKey, type LoyaltyCtx } from "./ledger";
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
  /** The registered account's name for this number, else the latest order's — MASKED ("Mona H."). */
  name: string | null;
  creditMinor: number;
  points: number;
  /**
   * How a spend will be authorised (review #3): `otp` — a code to the
   * customer's WhatsApp; `name` — the cashier confirms the masked name, up to
   * `rules.tillSpendLimit` per sale; `off` — the merchant turned till spending off.
   */
  verification: TillVerification;
};

export type TillVerification = "otp" | "name" | "off";

/**
 * The till's "look up a customer by phone" (spec §6). Read-only. Null when the
 * store runs no programme or the number is not a usable phone.
 */
export async function lookupForTill(tenantId: string, phone: string, now = new Date(), deps: TillDeps = {}): Promise<TillLookup | null> {
  if (!walletKey(phone)) return null;
  const otp = deps.otp !== undefined ? deps.otp : await resolveTillOtpProvider(tenantId);
  return withTenant(tenantId, async (tx) => {
    const rules = await getLoyaltyRulesTx(tx);
    if (!isProgrammeOn(rules)) return null;
    const wallet = await findWallet(tx, phone);
    const bal = wallet ? await walletBalance(tx, wallet.id, now) : null;
    return {
      rules, phone, name: await maskedNameTx(tx, phone),
      creditMinor: rules.creditEnabled ? Math.max(0, bal?.creditMinor ?? 0) : 0,
      points: rules.pointsEnabled ? Math.max(0, bal?.points ?? 0) : 0,
      verification: !rules.tillSpendEnabled ? "off" : otp ? "otp" : "name",
    };
  });
}

/** The registered account's name for this number, else the latest order's — masked. */
async function maskedNameTx(tx: Tx, phone: string): Promise<string | null> {
  const key = phoneKey(phone);
  const [account] = await tx.select({ name: customers.name }).from(customers)
    .where(eqPhoneKey(customers.phone, key)).limit(1);
  let name: string | null = account?.name ?? null;
  if (!name) {
    const [last] = await tx.select({ name: orders.customerName }).from(orders)
      .where(eqPhoneKey(orders.customerPhone, key)).orderBy(desc(orders.placedAt)).limit(1);
    name = last && last.name !== "Walk-in" ? last.name : null;
  }
  return maskName(name);
}

function eqPhoneKey(col: Column, key: string) {
  return sql`customer_phone_key(${col}) = ${key}`;
}

/** Test seam: the code channel. `null` = no WhatsApp sender; undefined = resolve it. */
export type TillDeps = { otp?: OtpProvider | null };

/**
 * The provider a till's spend code goes through, or null when there is none
 * (review #3). A code must reach the HANDSET, so only WhatsApp counts — an
 * emailed code proves nothing about who is at the counter. "A WhatsApp sender
 * is configured" means what it means for phone verification
 * (`resolveOtpProvider`): the platform's code channel is WhatsApp
 * (`OTP_CHANNEL=whatsapp`, which waits on Meta's authentication template)
 * AND the store has an active linked WhatsApp number to send from.
 */
export async function resolveTillOtpProvider(tenantId: string): Promise<OtpProvider | null> {
  if (configuredOtpChannel() !== "whatsapp") return null;
  // whatsapp_accounts is a control-plane table (no RLS); the tenant filter is the scope.
  const [sender] = await db.select().from(whatsappAccounts)
    .where(and(eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.status, "active"))).limit(1);
  return sender ? new WhatsAppOtpProvider(new CloudApiProvider(), sender) : null;
}

export type ClaimRequest = {
  phone: string;
  /** Money of store credit to hold. */
  credit: number;
  /** Whole points to hold. */
  points: number;
  /** The ticket's total, for the points share cap. */
  ticketTotal: number;
  /**
   * The cashier confirmed the masked name with the customer at the counter.
   * Required when no code can be sent (review #3).
   */
  nameConfirmed?: boolean;
};

export type ClaimResult = {
  claimId: string; credit: number; points: number; pointsValue: number;
  /** `otp`: the hold is not spendable until `verifyLoyaltyClaim` accepts the code sent to the customer. */
  verification: "otp" | "name";
};

/**
 * The online till's "use the balance" (spec §6). Every till sale is replayed
 * and a replay is never refused, so a balance can only be protected BEFORE
 * the sale: under the wallet lock this checks the amounts against what is
 * spendable (ledger less other tills' holds) and the programme's rules, and
 * holds them. The hold has no time limit; the sale redeems it or the till
 * releases it.
 *
 * The customer must authorise it (review #3, spec §6a): with a WhatsApp
 * sender, a one-time code goes to the wallet's number and the hold is spent
 * only once `verifyLoyaltyClaim` accepts it; without one, the cashier must
 * confirm the masked name and the hold may not exceed the merchant's per-sale
 * cap. The merchant can switch till spending off.
 */
export async function claimLoyalty(ctx: TillContext, req: ClaimRequest, now = new Date(), deps: TillDeps = {}): Promise<ClaimResult> {
  const creditMinor = toMinor(req.credit);
  const points = req.points;
  if (!Number.isFinite(req.credit) || creditMinor < 0 || !Number.isInteger(points) || points < 0 || (creditMinor === 0 && points === 0)) {
    throw new LoyaltyValidationError("nothing to claim");
  }
  if (!Number.isFinite(req.ticketTotal) || req.ticketTotal <= 0) throw new LoyaltyValidationError("the ticket has no total");
  const totalMinor = toMinor(req.ticketTotal);
  const otp = deps.otp !== undefined ? deps.otp : await resolveTillOtpProvider(ctx.tenantId);
  // Hashed before the transaction: scrypt is slow on purpose.
  const code = otp ? generateOtpCode() : null;
  const otpHash = code ? await hashOtpCode(code) : null;

  const held = await withTenant(ctx.tenantId, async (tx) => {
    const rules = await getLoyaltyRulesTx(tx);
    if (!isProgrammeOn(rules)) throw new LoyaltyUnavailableError("no programme");
    if (!rules.tillSpendEnabled) throw new LoyaltyUnavailableError("spending a balance at the till is switched off");
    if (creditMinor > 0 && !rules.creditEnabled) throw new LoyaltyUnavailableError("store credit is off");
    if (points > 0 && !rules.pointsEnabled) throw new LoyaltyUnavailableError("points are off");
    const value = points * toMinor(rules.pointValue);
    const limitMinor = toMinor(rules.tillSpendLimit);
    if (!otp) {
      if (req.nameConfirmed !== true) throw new LoyaltyValidationError("confirm the customer's name before using the balance");
      if (creditMinor + value > limitMinor) {
        throw new LoyaltyValidationError(`without a code sent to the customer, a till may use at most ${minorToMoney(limitMinor)} of a balance per sale`);
      }
    }
    const wallet = await lockWallet(tx, ctx.tenantId, req.phone, { create: false });
    if (!wallet) throw new LoyaltyBalanceChangedError();
    await settleExpiry(tx, tillCtx(ctx), wallet.id, now);
    const bal = await walletBalance(tx, wallet.id, now);
    if (points > 0) {
      if (points < rules.minRedeemPoints) throw new LoyaltyValidationError(`at least ${rules.minRedeemPoints} points`);
      if (value > Math.floor((totalMinor * rules.maxRedeemPercent) / 100)) throw new LoyaltyValidationError(`points can pay up to ${rules.maxRedeemPercent}% of a ticket`);
    }
    if (creditMinor + value > totalMinor) throw new LoyaltyValidationError("more than the ticket total");
    if (creditMinor > bal.creditMinor || points > bal.points) throw new LoyaltyBalanceChangedError();
    const maskedName = await maskedNameTx(tx, req.phone);
    const [claim] = await tx.insert(loyaltyClaims).values({
      tenantId: ctx.tenantId, walletId: wallet.id, deviceId: ctx.deviceId, cashierUserId: ctx.cashierUserId,
      creditAmount: minorToMoney(creditMinor), points, pointsValue: minorToMoney(value),
      ...(otp
        ? { verification: "otp", otpHash, otpExpiresAt: new Date(now.getTime() + OTP_TTL_MS) }
        : { verification: "name", verifiedAt: now }),
    }).returning({ id: loyaltyClaims.id });
    await recordAuditEvent(auditOf(ctx), {
      action: "loyalty.claimed", entityType: "loyalty_wallet", entityId: wallet.id,
      summary: otp
        ? `Till asked to use ${minorToMoney(creditMinor)} credit and ${points} points; a code was sent to the customer`
        : `Till held ${minorToMoney(creditMinor)} credit and ${points} points for a sale; the cashier confirmed the name ${maskedName ?? "(none on file)"}`,
      metadata: {
        claimId: claim.id, deviceId: ctx.deviceId, credit: minorToMoney(creditMinor), points, pointsValue: minorToMoney(value),
        check: otp ? "otp" : "name_confirmed", maskedName,
        ...(otp ? {} : { tillSpendLimit: minorToMoney(limitMinor) }),
      },
      actorType: "user",
    }, tx);
    const [store] = await tx.select({ name: tenants.name, country: tenants.country, locale: tenants.defaultLocale })
      .from(tenants).where(eq(tenants.id, ctx.tenantId)).limit(1);
    return { claimId: claim.id, value, phone: wallet.phone, store };
  });

  if (otp && code) {
    try {
      await otp.send({
        to: toWhatsappId(held.phone, (held.store?.country ?? "EG") as CountryCode),
        code, locale: held.store?.locale === "en" ? "en" : "ar", storeName: held.store?.name ?? "",
        ttlMs: OTP_TTL_MS, idempotencyKey: `loyalty-claim:${held.claimId}`,
        purpose: "till_spend", amount: minorToMoney(creditMinor + held.value),
      });
    } catch {
      await releaseClaimTx(ctx, held.claimId, "otp_send_failed");
      throw new LoyaltyUnavailableError("the code could not be sent to the customer");
    }
  }
  return { claimId: held.claimId, credit: creditMinor / 100, points, pointsValue: held.value / 100, verification: otp ? "otp" : "name" };
}

async function releaseClaimTx(ctx: TillContext, claimId: string, reason: string): Promise<void> {
  await withTenant(ctx.tenantId, async (tx) => {
    const [claim] = await tx.select().from(loyaltyClaims).where(eq(loyaltyClaims.id, claimId)).limit(1);
    if (!claim) return;
    await lockWalletById(tx, ctx.tenantId, claim.walletId);
    const released = await tx.update(loyaltyClaims).set({ releasedAt: new Date() })
      .where(and(eq(loyaltyClaims.id, claimId), isNull(loyaltyClaims.redeemedAt), isNull(loyaltyClaims.releasedAt)))
      .returning({ id: loyaltyClaims.id });
    if (released.length === 0) return;
    await recordAuditEvent(auditOf(ctx), {
      action: "loyalty.claim_released", entityType: "loyalty_wallet", entityId: claim.walletId,
      summary: "A till's hold on a balance was released", metadata: { claimId, deviceId: claim.deviceId, reason },
      actorType: "user",
    }, tx);
  });
}

export type VerifyClaimResult = { ok: true } | { ok: false; reason: "wrong_code" | "expired" | "locked" | "not_found" };

/**
 * The customer read the code back to the cashier (review #3). Only the
 * holding device, on an unspent, unreleased hold, within the code's ten
 * minutes. A wrong code counts; after `OTP_MAX_ATTEMPTS` the hold is released.
 */
export async function verifyLoyaltyClaim(ctx: TillContext, claimId: string, code: string, now = new Date()): Promise<VerifyClaimResult> {
  return withTenant(ctx.tenantId, async (tx) => {
    // The loyalty lock before the hold's row: the one lock order (spec §4).
    await lockTenantLoyalty(tx, ctx.tenantId);
    const [claim] = await tx.select().from(loyaltyClaims).where(eq(loyaltyClaims.id, claimId)).for("update").limit(1);
    if (!claim || claim.deviceId !== ctx.deviceId || claim.redeemedAt || claim.releasedAt) return { ok: false, reason: "not_found" };
    if (claim.verifiedAt) return { ok: true };
    if (claim.verification !== "otp" || !claim.otpHash) return { ok: false, reason: "not_found" };
    if (claim.otpAttempts >= OTP_MAX_ATTEMPTS) return { ok: false, reason: "locked" };
    if (!claim.otpExpiresAt || claim.otpExpiresAt.getTime() <= now.getTime()) return { ok: false, reason: "expired" };
    if (await verifyOtpCode(code.trim(), claim.otpHash)) {
      await tx.update(loyaltyClaims).set({ verifiedAt: now }).where(eq(loyaltyClaims.id, claimId));
      await recordAuditEvent(auditOf(ctx), {
        action: "loyalty.claim_verified", entityType: "loyalty_wallet", entityId: claim.walletId,
        summary: "The customer confirmed a till's use of their balance with the code sent to their phone",
        metadata: { claimId, deviceId: ctx.deviceId }, actorType: "user",
      }, tx);
      return { ok: true };
    }
    const attempts = claim.otpAttempts + 1;
    const locked = attempts >= OTP_MAX_ATTEMPTS;
    await tx.update(loyaltyClaims).set({ otpAttempts: attempts, ...(locked ? { releasedAt: now } : {}) }).where(eq(loyaltyClaims.id, claimId));
    await recordAuditEvent(auditOf(ctx), {
      action: locked ? "loyalty.claim_released" : "loyalty.claim_code_wrong", entityType: "loyalty_wallet", entityId: claim.walletId,
      summary: locked ? "A till's hold was released after too many wrong codes" : "A wrong code was entered for a till's use of a balance",
      metadata: { claimId, deviceId: ctx.deviceId, attempts, ...(locked ? { reason: "otp_failed" } : {}) }, actorType: "user",
    }, tx);
    return { ok: false, reason: locked ? "locked" : "wrong_code" };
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
  // The loyalty lock first, then the hold read under it: its state cannot
  // change (a sweep lapsing it, another sale redeeming it) before we write.
  await lockTenantLoyalty(tx, ctx.tenantId);
  const rules = await getLoyaltyRulesTx(tx);
  const claim = input.claimId
    ? (await tx.select().from(loyaltyClaims).where(eq(loyaltyClaims.id, input.claimId)).for("update").limit(1))[0]
    : undefined;
  const state: ClaimState = !claim ? "missing"
    : claim.deviceId !== ctx.deviceId ? "other_device"
    : claim.redeemedAt ? "redeemed"
    : claim.releasedAt ? "released"
    : claim.verification === "otp" && !claim.verifiedAt ? "unverified"
    : "held";

  if (!input.replay) {
    if (state === "unverified") throw new LoyaltyValidationError("enter the code the customer received before using the balance");
    if (state !== "held") throw new LoyaltyValidationError("a balance can only be used through the till's claim");
    if (toMinor(claim!.creditAmount) !== input.creditTenderedMinor || toMinor(claim!.pointsValue) !== input.pointsTenderedMinor) {
      throw new LoyaltyValidationError("the balance tenders must equal what the till held");
    }
  }

  // Whose balance paid: the hold's wallet (this till's hold, verified or
  // not), else the phone's, else whatever wallet a foreign/spent hold names.
  const own = state === "held" || state === "unverified";
  const wallet = claim && (own || !input.phone)
    ? await lockWalletById(tx, ctx.tenantId, claim.walletId)
    : input.phone ? await lockWallet(tx, ctx.tenantId, input.phone, { create: true }) : null;
  const ownHold = own && claim && wallet && claim.walletId === wallet.id ? claim : null;
  const held = state === "held" ? ownHold : null;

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
  else if (state === "unverified") causes.push("claim_unverified");
  else if (!held) causes.push("no_claim");
  else if (credit > heldCredit || points > heldPoints) causes.push("over_hold");
  if (input.pointsTenderedMinor > 0 && input.pointsTenderedMinor > capMinor) causes.push("points_over_cap");

  // This sale consumes its own hold, covered or not — it is not left holding.
  if (ownHold) {
    await tx.update(loyaltyClaims).set({ redeemedAt: new Date(), redeemedOrderId: input.orderId })
      .where(eq(loyaltyClaims.id, ownHold.id));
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
      // A hold no sale used in 24 hours, or a code hold whose code expired
      // unentered (it can never become spendable, review #3).
      const codeLapsed = and(eq(loyaltyClaims.verification, "otp"), isNull(loyaltyClaims.verifiedAt), lt(loyaltyClaims.otpExpiresAt, now));
      await lockTenantLoyalty(tx, t.id);
      const stale = await tx.update(loyaltyClaims).set({ releasedAt: now })
        .where(and(isNull(loyaltyClaims.redeemedAt), isNull(loyaltyClaims.releasedAt),
          or(lt(loyaltyClaims.createdAt, new Date(now.getTime() - olderThanMs)), codeLapsed)))
        .returning();
      for (const c of stale) {
        const lapsed = c.verification === "otp" && !c.verifiedAt && c.otpExpiresAt !== null && c.otpExpiresAt.getTime() < now.getTime();
        await recordAuditEvent({ tenantId: t.id, actorUserId: null, fingerprint: emptyFingerprint() }, {
          action: "loyalty.claim_released", entityType: "loyalty_wallet", entityId: c.walletId,
          summary: lapsed ? "A till's hold lapsed: the customer's code was never entered" : "A till's hold on a balance lapsed after 24 hours with no sale",
          metadata: { claimId: c.id, deviceId: c.deviceId, reason: lapsed ? "code_expired" : "stale" },
          actorType: "system",
        }, tx);
      }
      return stale.length;
    });
  }
  return total;
}
