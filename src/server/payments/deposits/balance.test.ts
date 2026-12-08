import { describe, it, expect, afterEach } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { confirmOrderPayment, transitionStatus, markPaid, listOrders, toOrderRow } from "@/server/ordering/service";
import { addTender } from "@/server/pos/record-sale";
import { setGatewayTransportForTests } from "@/server/payments/gateway/registry";
import { ingestGatewayWebhook } from "@/server/payments/gateway/webhook";
import { paymobCallback } from "@/server/payments/gateway/test-support";
import { reconcileMissingReceipts } from "@/server/fiscal/finalize";
import { etaTenantConfig, etaSubmissions } from "@/server/fiscal/schema";
import { activateFiscal } from "@/server/pos/test-helpers";
import { getOrderBalance, recordBalancePayment, cashToCollect, orderBalances } from "./balance";
import { BalanceDueError, BalanceNotRecordableError } from "./errors";
import { seedDepositStore, webOrder, cardDepositOrder, orderState, tillWithOpenShift, DEPOSIT_20, BALANCE_20, ONE_ITEM_TOTAL, type DepositSeed } from "./test-support";
import { eq } from "drizzle-orm";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import type { PosCashierContext } from "@/server/pos/require-cashier";

afterEach(() => setGatewayTransportForTests(null));

async function paidDepositOrder(s: DepositSeed) {
  const { orderId, attempt } = await cardDepositOrder(s);
  const call = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: attempt.gatewayOrderId!, amountMinor: attempt.amountMinor });
  expect(await ingestGatewayWebhook("paymob", call)).toMatchObject({ outcome: "applied" });
  return orderId;
}

const actor = (s: DepositSeed) => ({ tenantId: s.tenantId, userId: s.ownerId });

describe("balance due on a deposit order (#232)", () => {
  it("is the total less the deposit once the deposit is in", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDepositOrder(s);
    expect(await getOrderBalance(s.tenantId, orderId)).toEqual({ total: ONE_ITEM_TOTAL, paid: DEPOSIT_20, balance: BALANCE_20, deposit: DEPOSIT_20 });
    const { order, tenders } = await orderState(s.tenantId, orderId);
    // The courier hook: cash on delivery is the balance, never the total.
    expect(cashToCollect(order, tenders)).toBe(BALANCE_20);
  });

  it("refuses to complete the order while the balance is due, and allows everything before that", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDepositOrder(s);
    for (const to of ["confirmed", "preparing", "ready"] as const) await transitionStatus(s.tenantId, orderId, to, s.ownerId);
    await expect(transitionStatus(s.tenantId, orderId, "completed", s.ownerId)).rejects.toBeInstanceOf(BalanceDueError);
    await recordBalancePayment(actor(s), { orderId, collectedVia: "courier", reference: "Courier Ali", clientPaymentId: "bal-1" });
    await transitionStatus(s.tenantId, orderId, "completed", s.ownerId);
    expect((await orderState(s.tenantId, orderId)).order.status).toBe("completed");
  });

  it("records exactly the server's balance as one tender, marks the order paid and audits it, once", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDepositOrder(s);
    const first = await recordBalancePayment(actor(s), { orderId, collectedVia: "card_terminal", reference: "POS-77", clientPaymentId: "bal-1" });
    const again = await recordBalancePayment(actor(s), { orderId, collectedVia: "card_terminal", reference: "POS-77", clientPaymentId: "bal-1" });
    expect(first).toMatchObject({ amount: BALANCE_20, idempotent: false });
    expect(again).toMatchObject({ amount: BALANCE_20, idempotent: true });
    const st = await orderState(s.tenantId, orderId);
    expect(st.order.paymentStatus).toBe("paid");
    expect(st.tenders.map((t) => [t.method, t.amount]).sort()).toEqual([["card", BALANCE_20], ["card", DEPOSIT_20]].sort());
    expect(st.tenders.find((t) => t.clientPaymentId === "bal-1")).toMatchObject({ takenByUserId: s.ownerId, reference: "POS-77", gatewayProvider: null });
    const audits = st.audits.filter((a) => a.action === "payment.balance_recorded");
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata).toMatchObject({ amount: BALANCE_20, method: "card", deposit: DEPOSIT_20 });
    await expect(recordBalancePayment(actor(s), { orderId, collectedVia: "courier", reference: "Courier Ali", clientPaymentId: "bal-2" })).rejects.toMatchObject({ reason: "already_paid" });
  });

  it("refuses an order without a deposit, an unconfirmed deposit and a cancelled order", async () => {
    // Seeded first: each seed installs its own scripted gateway as THE transport.
    const noDeposit = await seedDepositStore({ policy: false });
    const s = await seedDepositStore();
    const cashOrder = await webOrder(noDeposit, { paymentMethod: "cash" });
    await expect(recordBalancePayment(actor(noDeposit), { orderId: cashOrder.orderId, collectedVia: "courier", reference: "Courier Ali", clientPaymentId: "x" }))
      .rejects.toMatchObject({ reason: "not_deposit" });

    const offline = await webOrder(s, { paymentMethod: "instapay", paymentReference: "IP-1" });
    await expect(recordBalancePayment(actor(s), { orderId: offline.orderId, collectedVia: "courier", reference: "Courier Ali", clientPaymentId: "x" }))
      .rejects.toBeInstanceOf(BalanceNotRecordableError);

    const orderId = await paidDepositOrder(s);
    await transitionStatus(s.tenantId, orderId, "cancelled", s.ownerId);
    await expect(recordBalancePayment(actor(s), { orderId, collectedVia: "courier", reference: "Courier Ali", clientPaymentId: "x" })).rejects.toMatchObject({ reason: "closed" });
  });

  it("does not let 'mark paid' skip recording the balance on a deposit order", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDepositOrder(s);
    await expect(markPaid(s.tenantId, orderId, s.ownerId)).rejects.toBeInstanceOf(BalanceDueError);
    expect((await orderState(s.tenantId, orderId)).order.paymentStatus).toBe("partially_paid");
  });

  it("takes the balance at the till through addTender, never more, and never before the deposit is confirmed", async () => {
    const s = await seedDepositStore();
    const ctx: PosCashierContext = {
      tenantId: s.tenantId, branchId: s.branchId, deviceId: "00000000-0000-4000-8000-000000000001", cashierUserId: s.ownerId,
      cashierName: "Owner", permissions: [], fingerprint: emptyFingerprint(),
    };

    const unconfirmed = await cardDepositOrder(s);
    await expect(addTender(ctx, unconfirmed.orderId, { method: "card", amount: 10, clientPaymentId: "t0" })).rejects.toThrow(/deposit/i);

    const orderId = await paidDepositOrder(s);
    await expect(addTender(ctx, orderId, { method: "card", amount: 109.81, clientPaymentId: "t1" })).rejects.toThrow(/exceeds/i);
    const receipt = await addTender(ctx, orderId, { method: "card", amount: 109.8, clientPaymentId: "t2" });
    expect(receipt).toMatchObject({ paymentStatus: "paid", paidAmount: 136.8 });
  });

  it("files ONE e-receipt for the whole order at full payment, not at the deposit", async () => {
    const s = await seedDepositStore();
    await activateFiscal(s.tenantId, "active");
    const orderId = await paidDepositOrder(s);
    await withTenant(s.tenantId, async (tx) => {
      await tx.update(etaTenantConfig).set({ createdAt: new Date(Date.now() - 2 * 3600_000) });
      await tx.update(orders).set({ placedAt: new Date(Date.now() - 30 * 60_000) }).where(eq(orders.id, orderId));
    });
    await reconcileMissingReceipts({ tenantId: s.tenantId }, { olderThanMs: 60_000 });
    const subs = () => withTenant(s.tenantId, (tx) => tx.select().from(etaSubmissions).where(eq(etaSubmissions.orderId, orderId)));
    expect(await subs()).toHaveLength(0);

    await recordBalancePayment(actor(s), { orderId, collectedVia: "courier", reference: "Courier Ali", clientPaymentId: "bal-1" });
    const filed = await subs();
    expect(filed).toHaveLength(1);
    expect(filed[0].docType).toBe("e_receipt");
    await reconcileMissingReceipts({ tenantId: s.tenantId }, { olderThanMs: 60_000 });
    expect(await subs()).toHaveLength(1);
  });

  it("a confirmed offline deposit is a tender, so the balance is the same", async () => {
    const s = await seedDepositStore();
    const placed = await webOrder(s, { paymentMethod: "instapay", paymentReference: "IP-9" });
    await confirmOrderPayment(s.tenantId, placed.orderId, s.ownerId);
    expect((await getOrderBalance(s.tenantId, placed.orderId)).balance).toBe(BALANCE_20);
  });

  // #232 review: the dashboard orders list shows the balance due, as the design
  // promises, and the till's queue reads the same figures — one query for the
  // whole list, never one per deposit order.
  it("lists what is still due on each open deposit order — counting partial till tenders — and nothing for the rest", async () => {
    const s = await seedDepositStore();
    const open = await paidDepositOrder(s);
    const partlyCollected = await paidDepositOrder(s);
    const till = await tillWithOpenShift(s);
    await addTender(till, partlyCollected, { method: "cash", amount: 9.8, tenderedAmount: 10, clientPaymentId: "part" });
    const settled = await paidDepositOrder(s);
    await recordBalancePayment(actor(s), { orderId: settled, collectedVia: "courier", reference: "Courier Ali", clientPaymentId: "bal-s" });
    const unconfirmed = await webOrder(s, { paymentMethod: "instapay", paymentReference: "IP-L" });
    const cancelled = await paidDepositOrder(s);
    await transitionStatus(s.tenantId, cancelled, "cancelled", s.ownerId);

    const orders = await listOrders(s.tenantId, {});
    const balances = await orderBalances(s.tenantId, orders);
    expect(Object.fromEntries(balances)).toEqual({ [open]: BALANCE_20, [partlyCollected]: "100.00" });
    expect(balances.has(unconfirmed.orderId)).toBe(false);

    const rows = orders.map((o) => toOrderRow(o, balances.get(o.id) ?? null));
    expect(rows.find((r) => r.id === open)?.balanceDue).toBe(BALANCE_20);
    expect(rows.find((r) => r.id === settled)?.balanceDue).toBeNull();
  });
});
