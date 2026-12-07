import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { notifications } from "@/server/notifications/schema";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeCartTotals } from "@/lib/order-totals";
import { DEFAULT_LOYALTY_RULES } from "@/lib/loyalty";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { ingestEvents, type SyncEvent } from "@/server/pos/sync-ingest";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { issueRefund } from "@/server/pos/refund";
import { updateLoyaltyProgram } from "./program";
import { adjustLoyaltyBalance, getPhoneBalance } from "./service";
import { claimLoyalty } from "./claims";
import { RefundLoyaltySplitError } from "./errors";
import { ledgerFor } from "./test-support";

/**
 * Every till sale reaches the server as a REPLAY (the outbox, `sync-ingest`).
 * These tests drive that path and check the review's finding: the wallet is
 * debited what the receipt says was tendered, the hold only decides whether
 * that is an anomaly.
 */

const PHONE = "01012345678";
const round2 = (n: number) => Math.round(n * 100) / 100;

type Tender = { method: "cash" | "card" | "store_credit" | "points"; amount: number };

async function store() {
  const s = await seedPosContext("owner");
  const shift = await openShiftForCtx(s.ctx);
  const actor = { tenantId: s.tenantId, actorUserId: s.ctx.cashierUserId, permissions: ROLE_PERMISSIONS.owner };
  await updateLoyaltyProgram(actor, { ...DEFAULT_LOYALTY_RULES, creditEnabled: true, pointsEnabled: true });
  const pricing = await getCheckoutPricing(s.tenantId);
  const totalFor = (quantity: number) => computeCartTotals(pricing, [{ unitPrice: 100, quantity }], 0).total;
  let seq = 0;
  /** Replays a sale of `quantity` pizzas paid with `balance` tenders, the rest in cash. */
  const replay = async (opts: { quantity?: number; balance: Tender[]; loyalty?: unknown; occurredAt?: Date }) => {
    const quantity = opts.quantity ?? 1;
    const total = totalFor(quantity);
    const cash = round2(total - opts.balance.reduce((x, t) => x + t.amount, 0));
    seq += 1;
    const event = {
      eventId: crypto.randomUUID(), deviceId: s.ctx.deviceId, seq, type: "sale.recorded",
      occurredAt: (opts.occurredAt ?? new Date(Date.now() - 60_000)).toISOString(), actorUserId: s.ctx.cashierUserId,
      payload: {
        shiftId: shift.id, clientOrderId: `replay-${seq}`,
        lines: [{ productId: s.productId, quantity, selectedOptionIds: [] }],
        lineSnapshots: [{ productId: s.productId, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity, lineTotal: 100 * quantity }],
        expectedTotal: total,
        payments: [
          ...opts.balance.map((t, i) => ({ clientPaymentId: `b${i}`, method: t.method, amount: t.amount })),
          ...(cash > 0 ? [{ clientPaymentId: "cash", method: "cash", amount: cash, tenderedAmount: cash }] : []),
        ],
        ...(opts.loyalty ? { loyalty: opts.loyalty } : {}),
      },
    } as SyncEvent;
    const [res] = await ingestEvents({ deviceId: s.ctx.deviceId, tenantId: s.tenantId, branchId: s.ctx.branchId, createdByUserId: s.ctx.cashierUserId }, [event]);
    expect(res.status).toBe("applied");
    const orderId = ((res as { result?: { orderId: string } }).result)!.orderId;
    return { orderId, total, cash };
  };
  const audits = async (action: string) =>
    (await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, action))));
  const alerts = async () => withTenant(s.tenantId, (tx) => tx.select().from(notifications));
  const refundActor = { tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.ctx.cashierUserId, permissions: [...s.ctx.permissions] };
  return { ...s, actor, replay, totalFor, audits, alerts, refundActor };
}

describe("replayed till sales debit what was tendered (review #1)", () => {
  it("hold 1.00, tender 500 in credit: the wallet is debited 500, the anomaly is audited, the owner alerted, and a refund must give 500 back to credit", async () => {
    const s = await store();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 1000, reason: "x" });
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 1, points: 0, ticketTotal: s.totalFor(5), nameConfirmed: true });
    const sale = await s.replay({ quantity: 5, balance: [{ method: "store_credit", amount: 500 }], loyalty: { phone: PHONE, claimId: claim.claimId } });

    const rows = await ledgerFor(s.tenantId, sale.orderId);
    expect(rows.filter((r) => r.entryType === "redeem").map((r) => [r.currency, r.amount])).toEqual([["credit", "-500.00"]]);
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(50_000);

    const [anomaly] = await s.audits("loyalty.tender_anomaly");
    expect(anomaly.metadata).toMatchObject({ causes: ["over_hold"], tenderedCredit: "500.00", heldCredit: "1.00", debitedCredit: "500.00", claimId: claim.claimId });
    const alerts = await s.alerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ targetRole: "owner", type: "system_alert" });

    const base = { orderId: sale.orderId, kind: "full" as const, lines: [], reasonCode: "customer_changed_mind" as const };
    await expect(issueRefund(s.refundActor, { ...base, clientRefundId: "r-0", payments: [{ method: "store_credit", amount: 1 }, { method: "cash", amount: round2(sale.total - 1) }] }))
      .rejects.toBeInstanceOf(RefundLoyaltySplitError);
    await issueRefund(s.refundActor, { ...base, clientRefundId: "r-1", payments: [{ method: "store_credit", amount: 500 }, { method: "cash", amount: sale.cash }] });
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(100_000);
  });

  it("a credit or points tender with no phone and no hold is accepted, debits nobody, and is an anomaly the owner hears about", async () => {
    const s = await store();
    const sale = await s.replay({ balance: [{ method: "store_credit", amount: 50 }] });
    expect(await ledgerFor(s.tenantId, sale.orderId)).toHaveLength(0);
    const [anomaly] = await s.audits("loyalty.tender_anomaly");
    expect(anomaly.metadata).toMatchObject({ causes: ["no_wallet"], tenderedCredit: "50.00", debitedCredit: "0.00", walletId: null });
    expect(await s.alerts()).toHaveLength(1);
  });

  it("a phone but no hold: debited the tendered amount (below zero if need be), anomaly audited", async () => {
    const s = await store();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 20, reason: "x" });
    await s.replay({ balance: [{ method: "store_credit", amount: 50 }], loyalty: { phone: PHONE } });
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(-3000);
    const [anomaly] = await s.audits("loyalty.tender_anomaly");
    expect(anomaly.metadata).toMatchObject({ causes: ["no_claim"], debitedCredit: "50.00" });
  });

  it("a tender within the hold debits the tendered amount, not the hold, and is no anomaly", async () => {
    const s = await store();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 100, reason: "x" });
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.totalFor(1), nameConfirmed: true });
    const sale = await s.replay({ balance: [{ method: "store_credit", amount: 30 }], loyalty: { phone: PHONE, claimId: claim.claimId } });
    const rows = await ledgerFor(s.tenantId, sale.orderId);
    expect(rows.filter((r) => r.entryType === "redeem").map((r) => r.amount)).toEqual(["-30.00"]);
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(7000);
    expect(await s.audits("loyalty.tender_anomaly")).toHaveLength(0);
    expect(await s.audits("loyalty.redeemed")).toHaveLength(1);
  });

  it("the owner is alerted once per cause per day, however many sales repeat it", async () => {
    const s = await store();
    await s.replay({ balance: [{ method: "store_credit", amount: 10 }] });
    await s.replay({ balance: [{ method: "store_credit", amount: 10 }] });
    await s.replay({ balance: [{ method: "store_credit", amount: 10 }], loyalty: { phone: PHONE } });
    expect(await s.audits("loyalty.tender_anomaly")).toHaveLength(3);
    expect((await s.alerts()).map((a) => a.entityId).sort()).toEqual(["no_claim", "no_wallet"]);
  });

  it("points above the programme's share of the SERVER's total are still debited, and flagged", async () => {
    const s = await store();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: 2000, reason: "x" });
    // The till claimed against a ticket total it reported as 200.00; the sale's real total is 114.00.
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 0, points: 1000, ticketTotal: 200, nameConfirmed: true });
    const sale = await s.replay({ balance: [{ method: "points", amount: 100 }], loyalty: { phone: PHONE, claimId: claim.claimId } });
    const rows = await ledgerFor(s.tenantId, sale.orderId);
    expect(rows.filter((r) => r.entryType === "redeem").map((r) => [r.amount, r.valueAmount])).toEqual([["-1000", "100.00"]]);
    const [anomaly] = await s.audits("loyalty.tender_anomaly");
    expect(anomaly.metadata).toMatchObject({ causes: ["points_over_cap"], saleTotal: s.totalFor(1).toFixed(2), pointsCap: (s.totalFor(1) / 2).toFixed(2) });
  });
});

describe("a replayed sale's points are dated by the server", () => {
  it("expiry runs from when the server received the sale, not the till's occurredAt", async () => {
    const s = await store();
    const longAgo = new Date(Date.now() - 400 * 86_400_000);
    const sale = await s.replay({ balance: [], loyalty: { phone: PHONE }, occurredAt: longAgo });
    const [earn] = (await ledgerFor(s.tenantId, sale.orderId)).filter((r) => r.entryType === "earn");
    expect(earn.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 360 * 86_400_000);
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.points).toBe(Number(earn.amount));
  });
});
