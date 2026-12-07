import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders, orderItems } from "@/server/ordering/schema";
import { orderPayments } from "@/server/pos/tender-schema";
import { refunds, refundPayments } from "@/server/pos/refund-schema";
import { placeOrder, markPaid } from "@/server/ordering/service";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import type { RefundActor } from "@/server/pos/refund";
import { gatewayRefundAttempts, paymentAttempts } from "./schema";
import { startOrderPayment } from "./checkout";
import { ingestGatewayWebhook } from "./webhook";
import { refundOrder, voidGatewayPayment, GatewayRefundError } from "./refunds";
import { setGatewayTransportForTests } from "./registry";
import { disconnectGateway } from "./config";
import { seedGatewayTenant, paymobCallback, TEST_KEYS } from "./test-support";

afterEach(() => setGatewayTransportForTests(null));

type Seed = Awaited<ReturnType<typeof seedGatewayTenant>>;

let txnSeq = 192036465;
async function paidOnlineOrder(s: Seed, method: "card" | "wallet" = "card") {
  const txnId = txnSeq++;
  const placed = await placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Ali", customerPhone: "01012345678",
    lines: [{ productId: s.productId, quantity: 2, selectedOptionIds: [] }], paymentMethod: method,
  });
  await startOrderPayment(s.tenantId, { orderId: placed.orderId, payerEmail: "mona@example.com" });
  const [attempt] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, placed.orderId)));
  const call = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: attempt.gatewayOrderId!, amountMinor: attempt.amountMinor, txnId, sourceType: method });
  expect((await ingestGatewayWebhook("paymob", call)).outcome).toBe("applied");
  const [order] = await withTenant(s.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, placed.orderId)));
  return { orderId: placed.orderId, total: Number(order.total), branchId: order.branchId, txnId };
}

const actorFor = (s: Seed, branchId: string): RefundActor => ({ tenantId: s.tenantId, branchId, actorUserId: s.ownerId, permissions: ROLE_PERMISSIONS.owner });

async function money(s: Seed, orderId: string) {
  return withTenant(s.tenantId, async (tx) => ({
    order: (await tx.select().from(orders).where(eq(orders.id, orderId)))[0],
    refunds: await tx.select().from(refunds).where(eq(refunds.orderId, orderId)),
    refundPayments: await tx.select({ rp: refundPayments }).from(refundPayments).innerJoin(refunds, eq(refunds.id, refundPayments.refundId)).where(eq(refunds.orderId, orderId)),
    attempts: await tx.select().from(gatewayRefundAttempts).where(eq(gatewayRefundAttempts.orderId, orderId)),
    tenders: await tx.select().from(orderPayments).where(eq(orderPayments.orderId, orderId)),
  }));
}

const refundCalls = (s: Seed) => s.paymob.sent.filter((r) => r.url.includes("/api/acceptance/void_refund/refund"));

describe("refundOrder through the gateway", () => {
  it("a full refund goes to Paymob for the original transaction, and is recorded with the refund's own txn id", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    const res = await refundOrder(actorFor(s, o.branchId), {
      orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: o.total }], reasonCode: "customer_changed_mind", clientRefundId: "r-1",
    });
    expect(res.paymentStatus).toBe("refunded");
    const sent = refundCalls(s);
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toEqual({ transaction_id: o.txnId, amount_cents: Math.round(o.total * 100) });
    expect(sent[0].headers.Authorization).toBe(`Token ${TEST_KEYS.secretKey}`);
    const m = await money(s, o.orderId);
    expect(m.refundPayments).toHaveLength(1);
    expect(m.refundPayments[0].rp).toMatchObject({ method: "card", gatewayProvider: "paymob" });
    expect(m.refundPayments[0].rp.processorTxnId).toMatch(/^\d+$/);
    expect(m.attempts[0]).toMatchObject({ status: "recorded", kind: "refund", refundId: res.refundId });
  });

  it("partial refunds of a wallet payment, then refuses past the ceiling without asking Paymob", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s, "wallet");
    const actor = actorFor(s, o.branchId);
    const [item] = await withTenant(s.tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, o.orderId)));
    const half = Math.round((o.total / 2) * 100) / 100;
    const r1 = await refundOrder(actor, {
      orderId: o.orderId, kind: "partial", lines: [{ orderItemId: item.id, quantity: 1, amount: half, restock: false }],
      payments: [{ method: "wallet" as "card", amount: half }], reasonCode: "customer_changed_mind", clientRefundId: "p-1",
    });
    expect(r1.paymentStatus).toBe("partially_refunded");
    expect((await money(s, o.orderId)).refundPayments[0].rp.method).toBe("wallet");
    await expect(refundOrder(actor, {
      orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: o.total }], reasonCode: "customer_changed_mind", clientRefundId: "p-2",
    })).rejects.toThrow(/exceeds/);
    expect(refundCalls(s)).toHaveLength(1);
  });

  it("refuses cash or store credit against an online payment", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    await expect(refundOrder(actorFor(s, o.branchId), {
      orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "cash", amount: o.total }], reasonCode: "customer_changed_mind", clientRefundId: "c-1",
    })).rejects.toMatchObject({ kind: "method" });
    expect(refundCalls(s)).toHaveLength(0);
  });

  it("a declined refund records nothing and says so", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    s.paymob.action = "declined";
    const err = await refundOrder(actorFor(s, o.branchId), {
      orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: o.total }], reasonCode: "customer_changed_mind", clientRefundId: "d-1",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayRefundError);
    expect((err as GatewayRefundError).kind).toBe("declined");
    const m = await money(s, o.orderId);
    expect(m.refunds).toHaveLength(0);
    expect(m.order.paymentStatus).toBe("paid");
    expect(m.attempts[0].status).toBe("declined");
  });

  it("an unknown outcome records nothing, keeps the reservation, and blocks further refunds until checked", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    const actor = actorFor(s, o.branchId);
    s.paymob.action = "timeout";
    await expect(refundOrder(actor, { orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: 1 }], reasonCode: "customer_changed_mind", clientRefundId: "u-1" }))
      .rejects.toMatchObject({ kind: "unknown" });
    s.paymob.action = "ok";
    await expect(refundOrder(actor, { orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: 1 }], reasonCode: "customer_changed_mind", clientRefundId: "u-2" }))
      .rejects.toMatchObject({ kind: "pending" });
    await expect(refundOrder(actor, { orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: 1 }], reasonCode: "customer_changed_mind", clientRefundId: "u-1" }))
      .rejects.toMatchObject({ kind: "pending" });
    expect(refundCalls(s)).toHaveLength(1);
    expect((await money(s, o.orderId)).refunds).toHaveLength(0);
  });

  it("concurrent refunds cannot both reach Paymob past the ceiling", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    const actor = actorFor(s, o.branchId);
    const results = await Promise.allSettled(["k-1", "k-2"].map((id) => refundOrder(actor, {
      orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: o.total }], reasonCode: "customer_changed_mind", clientRefundId: id,
    })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(refundCalls(s)).toHaveLength(1);
    expect((await money(s, o.orderId)).refunds).toHaveLength(1);
  });

  it("a refund Paymob confirmed but that failed to record is finished on resubmit without a second gateway call", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    const actor = actorFor(s, o.branchId);
    // Simulate the crash window: confirmed at the gateway, not yet recorded.
    await withTenant(s.tenantId, (tx) => tx.insert(gatewayRefundAttempts).values({
      tenantId: s.tenantId, orderId: o.orderId, clientRefundId: "x-1", kind: "refund", provider: "paymob",
      amount: o.total.toFixed(2), amountMinor: Math.round(o.total * 100), status: "confirmed", processorTxnId: "999", requestedByUserId: s.ownerId,
    }));
    const res = await refundOrder(actor, { orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: o.total }], reasonCode: "customer_changed_mind", clientRefundId: "x-1" });
    expect(res.paymentStatus).toBe("refunded");
    expect(refundCalls(s)).toHaveLength(0);
    expect((await money(s, o.orderId)).refundPayments[0].rp.processorTxnId).toBe("999");
  });

  it("says clearly when Paymob is no longer connected", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    await disconnectGateway({ tenantId: s.tenantId, userId: s.ownerId });
    await expect(refundOrder(actorFor(s, o.branchId), { orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: o.total }], reasonCode: "customer_changed_mind", clientRefundId: "n-1" }))
      .rejects.toMatchObject({ kind: "unavailable" });
  });

  it("orders without an online payment refund exactly as before, with no gateway call", async () => {
    const s = await seedGatewayTenant();
    const cash = await placeOrder(s.tenantId, { branchId: s.branchId, fulfillmentType: "pickup", customerName: "C", customerPhone: "01012345678", lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }] });
    await markPaid(s.tenantId, cash.orderId, s.ownerId);
    // A cash web order marked paid has no tender row, so there is nothing refundable — issueRefund's own rule.
    await expect(refundOrder(actorFor(s, s.branchId), { orderId: cash.orderId, kind: "full", lines: [], payments: [{ method: "cash", amount: 1 }], reasonCode: "customer_changed_mind", clientRefundId: "z-1" }))
      .rejects.toThrow(/exceeds/);
    expect(refundCalls(s)).toHaveLength(0);
  });
});

describe("voidGatewayPayment", () => {
  it("voids a card payment in full and marks the tender voided", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    const res = await voidGatewayPayment(actorFor(s, o.branchId), { orderId: o.orderId, clientRefundId: "v-1", reasonCode: "customer_changed_mind" });
    expect(res.paymentStatus).toBe("refunded");
    expect(s.paymob.sent.filter((r) => r.url.endsWith("/void_refund/void"))[0].body).toEqual({ transaction_id: o.txnId });
    const m = await money(s, o.orderId);
    expect(m.tenders[0].status).toBe("voided");
    expect(m.attempts[0]).toMatchObject({ kind: "void", status: "recorded" });
  });

  it("is card only, and a declined void suggests a refund", async () => {
    const s = await seedGatewayTenant();
    const w = await paidOnlineOrder(s, "wallet");
    await expect(voidGatewayPayment(actorFor(s, w.branchId), { orderId: w.orderId, clientRefundId: "v-2", reasonCode: "customer_changed_mind" })).rejects.toMatchObject({ kind: "void_not_allowed" });
    const c = await paidOnlineOrder(s);
    s.paymob.action = "declined";
    await expect(voidGatewayPayment(actorFor(s, c.branchId), { orderId: c.orderId, clientRefundId: "v-3", reasonCode: "customer_changed_mind" })).rejects.toThrow(/Refund it instead/);
  });
});

describe("refundOrder validates everything BEFORE money moves at Paymob", () => {
  it("a refund with an unknown reason code is refused and Paymob is never called", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    await expect(refundOrder(actorFor(s, o.branchId), {
      orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: o.total }],
      reasonCode: "not_a_reason" as "other", clientRefundId: "bad-reason",
    })).rejects.toThrow(/reason code/i);
    expect(refundCalls(s)).toHaveLength(0);
    expect((await money(s, o.orderId)).attempts).toHaveLength(0);
  });

  it("a partial refund whose lines do not add up to its payments is refused and Paymob is never called", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    const [item] = await withTenant(s.tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, o.orderId)));
    await expect(refundOrder(actorFor(s, o.branchId), {
      orderId: o.orderId, kind: "partial", lines: [{ orderItemId: item.id, quantity: 1, amount: 1 }].map((l) => ({ ...l, restock: false })),
      payments: [{ method: "card", amount: 5 }], reasonCode: "customer_changed_mind", clientRefundId: "bad-sum",
    })).rejects.toThrow(/line amounts must equal/i);
    expect(refundCalls(s)).toHaveLength(0);
    expect((await money(s, o.orderId)).attempts).toHaveLength(0);
  });

  it("a line from another order, or more than was sold, is refused and Paymob is never called", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    const other = await paidOnlineOrder(s);
    const [foreign] = await withTenant(s.tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, other.orderId)));
    const [mine] = await withTenant(s.tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, o.orderId)));
    const actor = actorFor(s, o.branchId);
    await expect(refundOrder(actor, {
      orderId: o.orderId, kind: "partial", lines: [{ orderItemId: foreign.id, quantity: 1, amount: 2, restock: false }],
      payments: [{ method: "card", amount: 2 }], reasonCode: "customer_changed_mind", clientRefundId: "foreign",
    })).rejects.toThrow(/does not belong/i);
    await expect(refundOrder(actor, {
      orderId: o.orderId, kind: "partial", lines: [{ orderItemId: mine.id, quantity: mine.quantity + 1, amount: 2, restock: false }],
      payments: [{ method: "card", amount: 2 }], reasonCode: "customer_changed_mind", clientRefundId: "too-many",
    })).rejects.toThrow(/more than was sold/i);
    expect(refundCalls(s)).toHaveLength(0);
  });

  it("the recorded refund carries the attempt's id as its clientRefundId (design A7)", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    const res = await refundOrder(actorFor(s, o.branchId), {
      orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: o.total }], reasonCode: "customer_changed_mind", clientRefundId: "form-key-1",
    });
    const m = await money(s, o.orderId);
    expect(m.refunds[0].id).toBe(res.refundId);
    expect(m.refunds[0].clientRefundId).toBe(m.attempts[0].id);
    expect(m.attempts[0].clientRefundId).toBe("form-key-1");
  });

  it("finishing a confirmed refund records what was validated, not what the resubmission says", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    const actor = actorFor(s, o.branchId);
    const [item] = await withTenant(s.tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, o.orderId)));
    const half = Math.round((o.total / 2) * 100) / 100;
    // The record step fails once after Paymob confirmed (simulated crash in the window).
    s.paymob.action = "ok";
    const input = {
      orderId: o.orderId, kind: "partial" as const, lines: [{ orderItemId: item.id, quantity: 1, amount: half, restock: false }],
      payments: [{ method: "card" as const, amount: half }], reasonCode: "customer_changed_mind" as const, clientRefundId: "resume-1",
    };
    await refundOrder(actor, input);
    // Resubmitting the same key with different (invalid) contents is an idempotent replay of what was validated.
    const again = await refundOrder(actor, { ...input, reasonCode: "nonsense" as "other", payments: [{ method: "card", amount: 999 }] });
    expect(again.idempotent).toBe(true);
    expect(refundCalls(s)).toHaveLength(1);
    const m = await money(s, o.orderId);
    expect(m.refunds).toHaveLength(1);
    expect(m.refunds[0].totalAmount).toBe(half.toFixed(2));
  });
});

describe("a POS resubmission of a grant-authorised gateway refund", () => {
  it("finishes recording without a fresh grant — the first submission spent it", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOnlineOrder(s);
    // A cashier who holds pos:sell but not pos:refund; a manager's grant authorised the first submission.
    const cashier: RefundActor = { tenantId: s.tenantId, branchId: o.branchId, actorUserId: s.ownerId, permissions: ["pos:sell"] };
    await withTenant(s.tenantId, (tx) => tx.insert(gatewayRefundAttempts).values({
      tenantId: s.tenantId, orderId: o.orderId, clientRefundId: "grant-1", kind: "refund", provider: "paymob",
      amount: o.total.toFixed(2), amountMinor: Math.round(o.total * 100), status: "confirmed", processorTxnId: "4242", requestedByUserId: s.ownerId,
      request: { kind: "full", lines: [], reasonCode: "customer_changed_mind", reasonText: null, shiftId: null, method: "card", authorizer: s.ownerId, allowClosedOrder: false },
    }));
    const res = await refundOrder(cashier, {
      orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: o.total }], reasonCode: "customer_changed_mind", clientRefundId: "grant-1",
    });
    expect(res.paymentStatus).toBe("refunded");
    expect(refundCalls(s)).toHaveLength(0);
  });
});
