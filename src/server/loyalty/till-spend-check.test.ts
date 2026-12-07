import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { customers } from "@/server/customers/schema";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeCartTotals } from "@/lib/order-totals";
import { DEFAULT_LOYALTY_RULES, type LoyaltyRules } from "@/lib/loyalty";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { updateLoyaltyProgram } from "./program";
import { adjustLoyaltyBalance, getPhoneBalance } from "./service";
import { claimLoyalty, lookupForTill, releaseStaleLoyaltyClaims, verifyLoyaltyClaim } from "./claims";
import type { OtpMessage, OtpProvider } from "@/server/auth/otp";
import { recordSale } from "@/server/pos/record-sale";
import { LoyaltyUnavailableError, LoyaltyValidationError } from "./errors";

/**
 * Review #3: spending a balance at the till needs a check. The lookup shows a
 * masked name only; a code goes to the customer's WhatsApp when the store has
 * a sender; until then the cashier confirms the masked name and a per-sale
 * cap applies; the merchant can switch till spending off.
 */

const PHONE = "01012345678";

async function till(rules: Partial<LoyaltyRules> = {}) {
  const s = await seedPosContext("owner");
  await openShiftForCtx(s.ctx);
  const actor = { tenantId: s.tenantId, actorUserId: s.ctx.cashierUserId, permissions: ROLE_PERMISSIONS.owner };
  await updateLoyaltyProgram(actor, { ...DEFAULT_LOYALTY_RULES, creditEnabled: true, pointsEnabled: true, ...rules });
  await adjustLoyaltyBalance(actor, { phone: PHONE, currency: "credit", amount: 500, reason: "x" });
  const total = computeCartTotals(await getCheckoutPricing(s.tenantId), [{ unitPrice: 100, quantity: 5 }], 0).total;
  const audits = async (action: string) => withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, action)));
  return { ...s, actor, total, audits };
}

describe("the till lookup shows a masked name", () => {
  it("first name and the initial of the last, never the full name", async () => {
    const s = await till();
    await withTenant(s.tenantId, (tx) => tx.insert(customers).values({
      tenantId: s.tenantId, name: "Mona Ahmed Hassan", email: "mona@x.com", phone: PHONE, passwordHash: "x",
    }));
    const found = await lookupForTill(s.tenantId, PHONE);
    expect(found?.name).toBe("Mona H.");
  });
});

describe("without a WhatsApp sender: the cashier confirms the masked name, up to a per-sale cap", () => {
  it("refuses a claim whose name the cashier has not confirmed", async () => {
    const s = await till();
    await expect(claimLoyalty(s.ctx, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.total })).rejects.toBeInstanceOf(LoyaltyValidationError);
    expect(await s.audits("loyalty.claimed")).toHaveLength(0);
  });

  it("holds up to 100.00 by default, refuses 100.01, and records the check in the audit event", async () => {
    const s = await till();
    await expect(claimLoyalty(s.ctx, { phone: PHONE, credit: 100.01, points: 0, ticketTotal: s.total, nameConfirmed: true }))
      .rejects.toThrow(/100\.00/);
    const ok = await claimLoyalty(s.ctx, { phone: PHONE, credit: 100, points: 0, ticketTotal: s.total, nameConfirmed: true });
    expect(ok).toMatchObject({ credit: 100, verification: "name" });
    const [claimed] = await s.audits("loyalty.claimed");
    expect(claimed.metadata).toMatchObject({ check: "name_confirmed", tillSpendLimit: "100.00" });
  });

  it("the merchant sets the cap", async () => {
    const s = await till({ tillSpendLimit: "300.00" });
    const ok = await claimLoyalty(s.ctx, { phone: PHONE, credit: 250, points: 0, ticketTotal: s.total, nameConfirmed: true });
    expect(ok.credit).toBe(250);
  });

  it("the merchant can switch spending at the till off", async () => {
    const s = await till({ tillSpendEnabled: false });
    await expect(claimLoyalty(s.ctx, { phone: PHONE, credit: 10, points: 0, ticketTotal: s.total, nameConfirmed: true }))
      .rejects.toBeInstanceOf(LoyaltyUnavailableError);
    // Looking a customer up (to earn) still works.
    expect((await lookupForTill(s.tenantId, PHONE))?.creditMinor).toBe(50_000);
  });
});

/** Captures what would have gone to the customer's WhatsApp. */
function fakeWhatsapp(opts: { fail?: boolean } = {}) {
  const sent: OtpMessage[] = [];
  const otp: OtpProvider = {
    channel: "whatsapp",
    async send(m) { if (opts.fail) throw new Error("meta down"); sent.push(m); },
  };
  return { otp, sent };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

describe("with a WhatsApp sender: a one-time code to the customer authorises the spend", () => {
  it("the lookup says a code will be needed; off and name are reported too", async () => {
    const s = await till();
    expect((await lookupForTill(s.tenantId, PHONE, new Date(), { otp: fakeWhatsapp().otp }))?.verification).toBe("otp");
    expect((await lookupForTill(s.tenantId, PHONE, new Date(), { otp: null }))?.verification).toBe("name");
    const off = await till({ tillSpendEnabled: false });
    expect((await lookupForTill(off.tenantId, PHONE, new Date(), { otp: fakeWhatsapp().otp }))?.verification).toBe("off");
  });

  it("sends the code to the wallet's number naming the amount; no name cap applies; the sale is refused until the code is entered", async () => {
    const s = await till();
    const wa = fakeWhatsapp();
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 300, points: 0, ticketTotal: s.total }, new Date(), { otp: wa.otp });
    expect(claim.verification).toBe("otp");
    expect(wa.sent).toHaveLength(1);
    expect(wa.sent[0]).toMatchObject({ to: "201012345678", purpose: "till_spend", amount: "300.00" });
    const cash = round2(s.total - 300);
    const sale = (id: string) => recordSale(s.ctx, {
      clientOrderId: id, lines: [{ productId: s.productId, quantity: 5, selectedOptionIds: [] }], expectedTotal: s.total,
      payments: [{ clientPaymentId: "p1", method: "store_credit", amount: 300 }, { clientPaymentId: "p2", method: "cash", amount: cash, tenderedAmount: cash }],
      loyalty: { phone: PHONE, claimId: claim.claimId },
    });
    await expect(sale("s-1")).rejects.toBeInstanceOf(LoyaltyValidationError);
    expect(await verifyLoyaltyClaim(s.ctx, claim.claimId, "000000" === wa.sent[0].code ? "111111" : "000000")).toEqual({ ok: false, reason: "wrong_code" });
    expect(await verifyLoyaltyClaim(s.ctx, claim.claimId, wa.sent[0].code)).toEqual({ ok: true });
    const receipt = await sale("s-2");
    expect(receipt.paymentStatus).toBe("paid");
    expect((await s.audits("loyalty.claim_verified"))).toHaveLength(1);
  });

  it("too many wrong codes release the hold", async () => {
    const s = await till();
    const wa = fakeWhatsapp();
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.total }, new Date(), { otp: wa.otp });
    const wrong = wa.sent[0].code === "999999" ? "888888" : "999999";
    for (let i = 0; i < 4; i++) expect((await verifyLoyaltyClaim(s.ctx, claim.claimId, wrong)).ok).toBe(false);
    expect(await verifyLoyaltyClaim(s.ctx, claim.claimId, wrong)).toEqual({ ok: false, reason: "locked" });
    expect(await verifyLoyaltyClaim(s.ctx, claim.claimId, wa.sent[0].code)).toEqual({ ok: false, reason: "not_found" });
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(50_000);
  });

  it("a code that cannot be sent releases the hold and says so", async () => {
    const s = await till();
    await expect(claimLoyalty(s.ctx, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.total }, new Date(), { otp: fakeWhatsapp({ fail: true }).otp }))
      .rejects.toBeInstanceOf(LoyaltyUnavailableError);
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(50_000);
  });

  it("a replayed sale on a hold whose code was never entered is still debited, as an anomaly", async () => {
    const s = await till();
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.total }, new Date(), { otp: fakeWhatsapp().otp });
    const cash = round2(s.total - 50);
    await recordSale(s.ctx, {
      clientOrderId: "r-1", lines: [{ productId: s.productId, quantity: 5, selectedOptionIds: [] }], expectedTotal: s.total,
      payments: [{ clientPaymentId: "p1", method: "store_credit", amount: 50 }, { clientPaymentId: "p2", method: "cash", amount: cash, tenderedAmount: cash }],
      loyalty: { phone: PHONE, claimId: claim.claimId },
      replay: { occurredAt: new Date(), lineSnapshots: [{ productId: s.productId, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 5, lineTotal: 500 }] },
    });
    const [anomaly] = await s.audits("loyalty.tender_anomaly");
    expect(anomaly.metadata).toMatchObject({ causes: ["claim_unverified"], debitedCredit: "50.00" });
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(45_000);
  });

  it("the sweep releases a hold whose code expired unused, so it stops blocking the balance", async () => {
    const s = await till();
    await claimLoyalty(s.ctx, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.total }, new Date(), { otp: fakeWhatsapp().otp });
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(45_000);
    expect(await releaseStaleLoyaltyClaims(new Date(Date.now() + 11 * 60_000))).toBe(1);
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(50_000);
  });
});

