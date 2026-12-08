import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { setGatewayTransportForTests } from "@/server/payments/gateway/registry";
import { ingestGatewayWebhook } from "@/server/payments/gateway/webhook";
import { paymobCallback } from "@/server/payments/gateway/test-support";
import { orderPayments } from "@/server/pos/tender-schema";
import { addTender } from "@/server/pos/record-sale";
import { buildXReport } from "@/server/analytics/pos-reports";
import { recordBalancePayment, listCollectedOutsideTill, type RecordBalanceInput } from "./balance";
import { BalanceNotRecordableError } from "./errors";
import { seedDepositStore, cardDepositOrder, confirmedOfflineDepositOrder, tillWithOpenShift, orderState, BALANCE_20, type DepositSeed } from "./test-support";

/**
 * #232 review, decision 4: a balance recorded on the dashboard is money taken
 * OUTSIDE the till. It never reads as counter cash, always says how it came in
 * with a reference, and is listed in a daily report; cash at the counter goes
 * through the till, into a shift and the X/Z reports.
 */

afterEach(() => setGatewayTransportForTests(null));

async function paidDepositOrder(s: DepositSeed) {
  const { orderId, attempt } = await cardDepositOrder(s);
  const call = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: attempt.gatewayOrderId!, amountMinor: attempt.amountMinor });
  expect(await ingestGatewayWebhook("paymob", call)).toMatchObject({ outcome: "applied" });
  return orderId;
}

const actor = (s: DepositSeed) => ({ tenantId: s.tenantId, userId: s.ownerId });
const cairoDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

describe("recording a balance on the dashboard (#232 review)", () => {
  it("stores how it was collected and never as cash: courier, transfer and other are 'other', a terminal slip is 'card'", async () => {
    const s = await seedDepositStore();
    const expected = { courier: "other", bank_transfer: "other", card_terminal: "card", other: "other" } as const;
    for (const via of Object.keys(expected) as (keyof typeof expected)[]) {
      const orderId = await paidDepositOrder(s);
      await recordBalancePayment(actor(s), { orderId, collectedVia: via, reference: `ref-${via}`, clientPaymentId: `bal-${via}` });
      const tender = (await orderState(s.tenantId, orderId)).tenders.find((t) => t.clientPaymentId === `bal-${via}`)!;
      expect(tender).toMatchObject({ method: expected[via], collectedVia: via, reference: `ref-${via}`, shiftId: null, amount: BALANCE_20 });
    }
  });

  it("refuses plain cash and a recording without a reference, and records nothing", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDepositOrder(s);
    await expect(recordBalancePayment(actor(s), { orderId, collectedVia: "cash", reference: "drawer", clientPaymentId: "c" } as unknown as RecordBalanceInput))
      .rejects.toMatchObject({ reason: "method_invalid" });
    await expect(recordBalancePayment(actor(s), { orderId, collectedVia: "courier", reference: "   ", clientPaymentId: "c" }))
      .rejects.toBeInstanceOf(BalanceNotRecordableError);
    await expect(recordBalancePayment(actor(s), { orderId, collectedVia: "courier", reference: "", clientPaymentId: "c" }))
      .rejects.toMatchObject({ reason: "reference_required" });
    expect((await orderState(s.tenantId, orderId)).tenders).toHaveLength(1);
  });
});

describe("the daily 'collected outside the till' report (#232 review)", () => {
  it("lists the balances recorded on the dashboard that day — not till tenders, gateway deposits or confirmed transfers", async () => {
    const s = await seedDepositStore();
    const byCourier = await paidDepositOrder(s);
    await recordBalancePayment(actor(s), { orderId: byCourier, collectedVia: "courier", reference: "Courier Ali", clientPaymentId: "bal-c" });
    // A confirmed transfer deposit and a till tender: both shiftless or in a shift, neither belongs here.
    const offline = await confirmedOfflineDepositOrder(s);
    const till = await tillWithOpenShift(s);
    await addTender(till, offline.orderId, { method: "cash", amount: 109.8, tenderedAmount: 110, clientPaymentId: "till-1" });

    const today = cairoDay(new Date());
    const rows = await listCollectedOutsideTill(s.tenantId, today, "Africa/Cairo");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orderId: byCourier, amount: BALANCE_20, collectedVia: "courier", reference: "Courier Ali", recordedBy: "Owner" });
    expect(typeof rows[0].orderNumber).toBe("number");

    // Another day is empty: the report is per day, in the store's timezone.
    await withTenant(s.tenantId, (tx) => tx.update(orderPayments).set({ createdAt: new Date(Date.now() - 3 * 86_400_000) }).where(eq(orderPayments.clientPaymentId, "bal-c")));
    expect(await listCollectedOutsideTill(s.tenantId, today, "Africa/Cairo")).toEqual([]);
  });

  it("cash taken at the counter lands in the open shift and its X report, not in the outside-the-till report", async () => {
    const s = await seedDepositStore();
    const offline = await confirmedOfflineDepositOrder(s);
    const till = await tillWithOpenShift(s);
    const before = await buildXReport(till);
    await addTender(till, offline.orderId, { method: "cash", amount: 109.8, tenderedAmount: 110, clientPaymentId: "till-1" });
    const tender = (await orderState(s.tenantId, offline.orderId)).tenders.find((t) => t.clientPaymentId === "till-1")!;
    expect(tender.shiftId).not.toBeNull();
    expect(tender.collectedVia).toBeNull();
    // The drawer the X/Z report counts against now expects that cash.
    const after = await buildXReport(till);
    expect(after.expectedDrawerCash - before.expectedDrawerCash).toBeCloseTo(109.8, 2);
    expect(await listCollectedOutsideTill(s.tenantId, cairoDay(new Date()), "Africa/Cairo")).toEqual([]);
  });
});
