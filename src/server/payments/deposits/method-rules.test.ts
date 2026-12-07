import { describe, it, expect, afterEach } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { setGatewayTransportForTests } from "@/server/payments/gateway/registry";
import { recordSale } from "@/server/pos/record-sale";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { savePaymentMethodRule, removePaymentMethodRule, listPaymentMethodRules, getPaymentMethodRule, PaymentMethodRuleInvalidError } from "./method-rules";
import { paymentMethodRules } from "./schema";
import { seedDepositStore, webOrder, orderState } from "./test-support";

afterEach(() => setGatewayTransportForTests(null));

describe("payment-method rules (#232)", () => {
  it("saves one rule per method, replaces it, removes it — every change audited", async () => {
    const s = await seedDepositStore({ policy: false });
    const actor = { tenantId: s.tenantId, userId: s.ownerId };
    await savePaymentMethodRule(actor, { method: "card", kind: "discount", valueType: "percent", value: "5" });
    await savePaymentMethodRule(actor, { method: "card", kind: "discount", valueType: "percent", value: "7.5" });
    await savePaymentMethodRule(actor, { method: "cash", kind: "fee", valueType: "fixed", value: "10" });
    expect((await listPaymentMethodRules(s.tenantId)).sort((a, b) => a.method.localeCompare(b.method))).toEqual([
      { method: "card", kind: "discount", valueType: "percent", value: 7.5 },
      { method: "cash", kind: "fee", valueType: "fixed", value: 10 },
    ]);
    await removePaymentMethodRule(actor, "cash");
    expect(await getPaymentMethodRule(s.tenantId, "cash")).toBeNull();
    const { audits } = await orderState(s.tenantId, "00000000-0000-4000-8000-000000000000");
    expect(audits.filter((a) => a.action === "payment.method_rule_updated")).toHaveLength(3);
    expect(audits.find((a) => a.action === "payment.method_rule_removed")?.metadata).toMatchObject({ method: "cash", before: { kind: "fee", value: "10.00" } });
  });

  it("refuses bad rules and writes nothing", async () => {
    const s = await seedDepositStore({ policy: false });
    const actor = { tenantId: s.tenantId, userId: s.ownerId };
    for (const bad of [
      { method: "bitcoin", kind: "fee", valueType: "fixed", value: "1" },
      { method: "card", kind: "bonus", valueType: "fixed", value: "1" },
      { method: "card", kind: "fee", valueType: "percent", value: "100" },
      { method: "card", kind: "fee", valueType: "fixed", value: "0" },
      { method: "card", kind: "fee", valueType: "fixed", value: "1.234" },
    ]) {
      await expect(savePaymentMethodRule(actor, bad)).rejects.toBeInstanceOf(PaymentMethodRuleInvalidError);
    }
    expect(await listPaymentMethodRules(s.tenantId)).toEqual([]);
  });

  it("is isolated per tenant and fails closed without app.tenant_id", async () => {
    const a = await seedDepositStore({ policy: false });
    const b = await seedDepositStore({ policy: false });
    await savePaymentMethodRule({ tenantId: a.tenantId, userId: a.ownerId }, { method: "card", kind: "fee", valueType: "fixed", value: "3" });
    expect(await withTenant(a.tenantId, (tx) => tx.select().from(paymentMethodRules))).toHaveLength(1);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(paymentMethodRules))).toHaveLength(0);
    expect(await db.select().from(paymentMethodRules)).toHaveLength(0);
    await expect(withTenant(b.tenantId, (tx) => tx.insert(paymentMethodRules).values({ tenantId: a.tenantId, method: "cash", kind: "fee", valueType: "fixed", value: "1" }))).rejects.toThrow();
  });
});

describe("placing an order with a payment-method rule (#232)", () => {
  it("a card discount lowers the taxable base and is stored inside the order discount", async () => {
    const s = await seedDepositStore({ policy: false });
    await savePaymentMethodRule({ tenantId: s.tenantId, userId: s.ownerId }, { method: "card", kind: "discount", valueType: "percent", value: "10" });
    const placed = await webOrder(s, { paymentMethod: "card" });
    const { order } = await orderState(s.tenantId, placed.orderId);
    // 120 - 12 = 108; VAT 14% = 15.12; total 123.12
    expect(order).toMatchObject({ subtotal: "108.00", vatAmount: "15.12", total: "123.12", discountAmount: "12.00", paymentMethodDiscount: "12.00", paymentMethodFee: "0.00" });
  });

  it("a cash fee is added after VAT, and a store without rules is unchanged", async () => {
    const s = await seedDepositStore({ policy: false });
    const plain = await webOrder(s, { paymentMethod: "cash" });
    expect((await orderState(s.tenantId, plain.orderId)).order).toMatchObject({ total: "136.80", paymentMethodFee: "0.00", discountAmount: "0.00" });

    await savePaymentMethodRule({ tenantId: s.tenantId, userId: s.ownerId }, { method: "cash", kind: "fee", valueType: "fixed", value: "10" });
    const placed = await webOrder(s, { paymentMethod: "cash", expectedTotal: 146.8 });
    expect((await orderState(s.tenantId, placed.orderId)).order).toMatchObject({ subtotal: "120.00", vatAmount: "16.80", total: "146.80", paymentMethodFee: "10.00" });
  });

  it("takes the deposit from the adjusted total", async () => {
    const s = await seedDepositStore();
    await savePaymentMethodRule({ tenantId: s.tenantId, userId: s.ownerId }, { method: "card", kind: "discount", valueType: "percent", value: "10" });
    const placed = await webOrder(s, { paymentMethod: "card" });
    // 20% of 123.12 = 24.62 → 25
    expect((await orderState(s.tenantId, placed.orderId)).order).toMatchObject({ total: "123.12", depositAmount: "25.00" });
  });

  it("never applies at the till", async () => {
    const pos = await seedPosContext();
    await savePaymentMethodRule({ tenantId: pos.tenantId, userId: pos.ctx.cashierUserId }, { method: "cash", kind: "fee", valueType: "fixed", value: "10" });
    await openShiftForCtx(pos.ctx);
    const r = await recordSale(pos.ctx, {
      clientOrderId: crypto.randomUUID(),
      lines: [{ productId: pos.productId, quantity: 1, selectedOptionIds: [] }],
      payments: [{ method: "cash", amount: pos.total, clientPaymentId: crypto.randomUUID() }],
      expectedTotal: pos.total,
    });
    const { order } = await orderState(pos.tenantId, r.orderId);
    expect(order.paymentMethodFee).toBe("0.00");
    expect(Number(order.total)).toBe(pos.total);
  });
});

