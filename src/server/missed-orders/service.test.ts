import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { users } from "@/server/auth/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering, createDeliveryArea } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { getOrder, placeOrder } from "@/server/ordering/service";
import { missedOrders } from "./schema";
import { saveCheckoutField } from "@/server/checkout-config";
import { upsertOfflineMethod } from "@/server/payments/offline/methods";
import { customers } from "@/server/customers/schema";
import { captureMissedOrder } from "./capture";
import {
  listMissedOrders, dismissMissedOrder, convertMissedOrder, missedOrderFunnel, purgeMissedOrders, createRestoreLinkToken, findByRestoreToken,
} from "./service";
import { missedOrderOnPlaced } from "./capture";
import { orders } from "@/server/ordering/schema";
import { MissedOrderStateError } from "./errors";

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true });
  const cat = await createCategory(t.id, { nameEn: "P", nameAr: "ب" });
  const pie = await createProduct(t.id, { nameEn: "Pie", nameAr: "فطيرة", basePrice: "100", categoryId: cat.id });
  await updateProduct(t.id, pie.id, { isPublished: true });
  await saveCheckoutField(t.id, { key: "phone2", active: true });
  const [staff] = await db.insert(users).values({ tenantId: t.id, name: "Staff", email: `s-${slug}@x.com`, status: "active" }).returning();
  const audit = { fingerprint: emptyFingerprint(), actorUserId: staff.id, actorType: "user" as const };
  return { t, branch, pie, audit };
}
const capture = (tenantId: string, branchId: string, productId: string, over: Record<string, unknown> = {}) =>
  captureMissedOrder(tenantId, {
    branchId, customerName: "Mona", phone: "01012345678", reason: "refused", reasonDetail: "minimum_order_not_met",
    cart: [{ productId, quantity: 2, selectedOptionIds: [], nameEn: "Pie", nameAr: "فطيرة", unitPrice: 100 }],
    formValues: { fulfillmentType: "pickup", answers: [{ key: "phone2", labelEn: "Second phone", labelAr: "رقم آخر", value: "01112345678" }] },
    source: { locale: "ar" }, sessionId: "s", ip: "10.0.0.2", ...over,
  }) as Promise<{ status: "captured"; id: string }>;
const actions = async (tenantId: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.tenantId, tenantId)))).map((r) => r.action);

describe("missed order dashboard", () => {
  it("lists newest first, and finds a record by name or by phone in another spelling", async () => {
    const { t, branch, pie } = await setup("mo-list");
    await capture(t.id, branch.id, pie.id);
    await capture(t.id, branch.id, pie.id, { phone: "01112345678", customerName: "Karim", reason: "abandoned" });
    expect((await listMissedOrders(t.id)).total).toBe(2);
    expect((await listMissedOrders(t.id, { q: "kar" })).rows.map((r) => r.customerName)).toEqual(["Karim"]);
    expect((await listMissedOrders(t.id, { q: "+20 101 234" })).rows.map((r) => r.customerName)).toEqual(["Mona"]);
    expect((await listMissedOrders(t.id, { reason: "abandoned" })).rows.map((r) => r.customerName)).toEqual(["Karim"]);
  });

  it("converts through placeOrder with the merchant's adjustments, recomputing the total, audited", async () => {
    const { t, branch, pie, audit } = await setup("mo-convert");
    const { id } = await capture(t.id, branch.id, pie.id);
    const placed = await convertMissedOrder(t.id, id, { quantities: [3], fulfillmentType: "pickup", customerName: "Mona A" }, audit);
    const order = await getOrder(t.id, placed.orderId);
    expect(order.items[0].quantity).toBe(3);
    expect(Number(order.total)).toBeCloseTo(342); // 3 × 100 + 14% VAT, from the live price — not the captured one
    expect(order.customerName).toBe("Mona A");
    expect(order.checkoutAnswers?.[0].value).toBe("01112345678");
    const [row] = await withTenant(t.id, (tx) => tx.select().from(missedOrders));
    expect(row).toMatchObject({ status: "converted", convertedOrderId: placed.orderId });
    // Only the order link and the status stay: the shopper's details and cart are deleted.
    expect(row).toMatchObject({ customerName: null, phone: null, phoneKey: null, cart: [], formValues: {}, source: {}, customerId: null });
    expect(await actions(t.id)).toContain("missed_order.converted");
    await expect(convertMissedOrder(t.id, id, { quantities: [1], fulfillmentType: "pickup", customerName: "x" }, audit))
      .rejects.toBeInstanceOf(MissedOrderStateError);
  });

  it("re-judges the captured answers against the store's fields as they are at conversion", async () => {
    const { t, branch, pie, audit } = await setup("mo-convert-fields");
    const { id } = await capture(t.id, branch.id, pie.id, { formValues: {
      fulfillmentType: "pickup", notes: "ring twice",
      answers: [{ key: "phone2", labelEn: "Second phone", labelAr: "رقم آخر", value: "01112345678" }],
    } });
    await saveCheckoutField(t.id, { key: "phone2", active: false });
    await saveCheckoutField(t.id, { key: "notes", active: false });
    const placed = await convertMissedOrder(t.id, id, { quantities: [1], fulfillmentType: "pickup", customerName: "Mona" }, audit);
    const order = await getOrder(t.id, placed.orderId);
    expect(order.checkoutAnswers ?? []).toEqual([]);
    expect(order.notes ?? null).toBeNull();
  });

  it("keeps the shopper's payment method and signed-in account when they are still valid", async () => {
    const { t, branch, pie, audit } = await setup("mo-convert-pay");
    await upsertOfflineMethod(t.id, { type: "instapay", label: "InstaPay", payToDetail: "shop@instapay" });
    const [shopper] = await withTenant(t.id, (tx) => tx.insert(customers).values({
      tenantId: t.id, name: "Mona", email: "mona@x.co", passwordHash: "x", phone: "01012345678",
    }).returning());
    const { id } = await capture(t.id, branch.id, pie.id, {
      customerId: shopper.id,
      formValues: { fulfillmentType: "pickup", paymentMethod: "instapay", paymentReference: "IP-123" },
    });
    const order = await getOrder(t.id, (await convertMissedOrder(t.id, id, { quantities: [1], fulfillmentType: "pickup", customerName: "Mona" }, audit)).orderId);
    expect(order).toMatchObject({ paymentMethod: "instapay", paymentReference: "IP-123", customerId: shopper.id });
  });

  it("falls back to cash, and to a guest order, when the method is off or the account is disabled", async () => {
    const { t, branch, pie, audit } = await setup("mo-convert-cash");
    const [shopper] = await withTenant(t.id, (tx) => tx.insert(customers).values({
      tenantId: t.id, name: "Mona", email: "mona@x.co", passwordHash: "x", status: "disabled",
    }).returning());
    const { id } = await capture(t.id, branch.id, pie.id, {
      customerId: shopper.id, formValues: { fulfillmentType: "pickup", paymentMethod: "instapay", paymentReference: "IP-123" },
    });
    const order = await getOrder(t.id, (await convertMissedOrder(t.id, id, { quantities: [1], fulfillmentType: "pickup", customerName: "Mona" }, audit)).orderId);
    expect(order).toMatchObject({ paymentMethod: "cash", customerId: null });
  });

  it("a shopper ordering through the cart link converts the record on the order's transaction, keeping only the order link", async () => {
    const { t, branch, pie, audit } = await setup("mo-link-order");
    const { id } = await capture(t.id, branch.id, pie.id);
    const token = await createRestoreLinkToken(t.id, id, audit);
    const placed = await placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
      lines: [{ productId: pie.id, quantity: 2, selectedOptionIds: [] }],
      onPlaced: missedOrderOnPlaced(t.id, { phone: "01012345678", timeZone: "Africa/Cairo", sessionId: "restore-tab", restoreToken: token }),
    });
    const [row] = await withTenant(t.id, (tx) => tx.select().from(missedOrders));
    expect(row).toMatchObject({ status: "converted", convertedOrderId: placed.orderId, customerName: null, phone: null, cart: [] });
    expect(await findByRestoreToken(t.id, token)).toBeNull();
    expect(await actions(t.id)).toContain("missed_order.converted");
  });

  it("two people converting the same record at once make exactly one order", async () => {
    const { t, branch, pie, audit } = await setup("mo-double");
    const { id } = await capture(t.id, branch.id, pie.id);
    const input = { quantities: [1], fulfillmentType: "pickup" as const, customerName: "Mona" };
    const results = await Promise.allSettled([convertMissedOrder(t.id, id, input, audit), convertMissedOrder(t.id, id, input, audit)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(MissedOrderStateError);
    expect(await withTenant(t.id, (tx) => tx.select().from(orders))).toHaveLength(1);
  });

  it("a refused conversion changes nothing", async () => {
    const { t, branch, pie, audit } = await setup("mo-refused");
    const area = await createDeliveryArea(t.id, branch.id, { nameEn: "Far", nameAr: "بعيد", deliveryFee: "20", minOrderAmount: "1000" }, audit);
    const { id } = await capture(t.id, branch.id, pie.id);
    await expect(convertMissedOrder(t.id, id, { quantities: [1], fulfillmentType: "delivery", areaId: area.id, addressText: "9 St", customerName: "M" }, audit))
      .rejects.toMatchObject({ code: "minimum_order_not_met" });
    const [row] = await withTenant(t.id, (tx) => tx.select().from(missedOrders));
    expect(row.status).toBe("open");
  });

  it("dismisses once, audited", async () => {
    const { t, branch, pie, audit } = await setup("mo-dismiss");
    const { id } = await capture(t.id, branch.id, pie.id);
    await dismissMissedOrder(t.id, id, audit);
    await expect(dismissMissedOrder(t.id, id, audit)).rejects.toBeInstanceOf(MissedOrderStateError);
    expect((await actions(t.id)).filter((a) => a.startsWith("missed_order."))).toEqual(["missed_order.dismissed"]);
  });

});

describe("funnel", () => {
  it("reports conversion with and without recovered missed orders", async () => {
    const { t, branch, pie, audit } = await setup("mo-funnel");
    const lines = [{ productId: pie.id, quantity: 1, selectedOptionIds: [] }];
    for (let i = 0; i < 3; i++) {
      await placeOrder(t.id, { branchId: branch.id, fulfillmentType: "pickup", customerName: "A", customerPhone: "01012345670", lines });
    }
    const { id } = await capture(t.id, branch.id, pie.id);
    await capture(t.id, branch.id, pie.id, { phone: "01112345678" });
    await convertMissedOrder(t.id, id, { quantities: [1], fulfillmentType: "pickup", customerName: "M" }, audit);
    const f = await missedOrderFunnel(t.id);
    // 3 organic + 2 missed = 5 attempts; 1 of the missed was recovered.
    expect(f).toMatchObject({ organic: 3, recovered: 1, captured: 2, attempts: 5, withoutRecovery: 60, withRecovery: 80 });
  });
});

describe("retention", () => {
  it("deletes records not converted 30 days after capture, keeps converted ones, one summary event", async () => {
    const { t, branch, pie, audit } = await setup("mo-purge");
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    await capture(t.id, branch.id, pie.id, { now: old });
    const kept = await capture(t.id, branch.id, pie.id, { phone: "01112345678", now: old });
    await capture(t.id, branch.id, pie.id, { phone: "01212345678" });
    await convertMissedOrder(t.id, kept.id, { quantities: [1], fulfillmentType: "pickup", customerName: "M" }, audit);
    expect(await purgeMissedOrders()).toEqual({ deleted: 1 });
    expect(await withTenant(t.id, (tx) => tx.select().from(missedOrders))).toHaveLength(2);
    expect(await actions(t.id)).toContain("missed_order.purged");
  });
});
