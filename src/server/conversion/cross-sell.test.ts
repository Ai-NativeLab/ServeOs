import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering, createDeliveryArea } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { setBundleComponents } from "@/server/catalog/bundles";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { setVatEnabled } from "@/server/tenancy/settings";
import { placeOrder, getOrder, cancelOrderByToken, transitionStatus, markPaid } from "@/server/ordering/service";
import { orders } from "@/server/ordering/schema";
import { createPromotion } from "@/server/promotions/service";
import { setRelatedProducts, listRelatedProducts, oftenBoughtTogether, crossSellMap, cartSuggestions } from "./cross-sell";
import { postPurchaseOfferFor, acceptPostPurchaseOffer, orderLinksFor } from "./post-purchase";
import { getConversionSettings, updateConversionSettings, DEFAULT_CONVERSION_SETTINGS } from "./settings";
import { conversionEvents, orderLinks, productRelated } from "./schema";
import { ConversionSettingsError, CrossSellError, OfferUnavailableError } from "./errors";

// Conversion spec §4 (and the settings §4–§6 share).

async function seedOwner(tenantId: string): Promise<string> {
  const [u] = await db.insert(users).values({ tenantId, name: "Owner", email: `${tenantId}@x.com`, status: "active" }).returning();
  return u.id;
}

const audit = { fingerprint: emptyFingerprint(), actorUserId: null };

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Food", nameAr: "طعام" });
  const make = async (nameEn: string, basePrice: string) => {
    const p = await createProduct(t.id, { nameEn, nameAr: nameEn, basePrice, categoryId: cat.id });
    await updateProduct(t.id, p.id, { isPublished: true });
    return p;
  };
  const [a, b, c, d] = [await make("A", "50"), await make("B", "20"), await make("C", "10"), await make("D", "5")];
  const area = await createDeliveryArea(t.id, branch.id, { nameEn: "Maadi", nameAr: "المعادي", deliveryFee: "25", minOrderAmount: "40" });
  await setVatEnabled(t.id, false);
  return { t, branch, a, b, c, d, area };
}

const order = (branchId: string, productIds: string[], extra: Record<string, unknown> = {}) => ({
  branchId, fulfillmentType: "pickup" as const, customerName: "Mona", customerPhone: "01012345678",
  lines: productIds.map((productId) => ({ productId, quantity: 1, selectedOptionIds: [] })), ...extra,
});
const complete = (tenantId: string, orderId: string) =>
  withTenant(tenantId, (tx) => tx.update(orders).set({ status: "completed" }).where(eq(orders.id, orderId)));
const actions = async (tenantId: string) => (await withTenant(tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);

describe("related products", () => {
  it("are set per product (audited), validated, and override often-bought-together", async () => {
    const { t, a, b, c } = await setup("cs-set");
    await setRelatedProducts(t.id, a.id, [c.id, b.id], audit);
    expect(await listRelatedProducts(t.id)).toEqual({ [a.id]: [c.id, b.id] });
    expect(await actions(t.id)).toContain("cross_sell.related_set");
    await expect(setRelatedProducts(t.id, a.id, [a.id], audit)).rejects.toBeInstanceOf(CrossSellError);
    await expect(setRelatedProducts(t.id, a.id, [crypto.randomUUID()], audit)).rejects.toBeInstanceOf(CrossSellError);
    await setRelatedProducts(t.id, a.id, [], audit);
    expect(await listRelatedProducts(t.id)).toEqual({});
  });

  it("often bought together counts only completed orders with at least two shared", async () => {
    const { t, branch, a, b, c, d } = await setup("cs-together");
    for (let i = 0; i < 2; i++) await complete(t.id, (await placeOrder(t.id, order(branch.id, [a.id, b.id]))).orderId);
    await complete(t.id, (await placeOrder(t.id, order(branch.id, [a.id, d.id]))).orderId); // once only
    await placeOrder(t.id, order(branch.id, [a.id, c.id])); // pending
    await placeOrder(t.id, order(branch.id, [a.id, c.id])); // pending
    const together = await oftenBoughtTogether(t.id);
    expect(together[a.id]).toEqual([b.id]);
    expect(together[b.id]).toEqual([a.id]);
    expect(together[c.id]).toBeUndefined();
    // The merchant's choice wins for the product it is set on.
    await setRelatedProducts(t.id, a.id, [d.id], audit);
    const map = await crossSellMap(t.id, { oftenBoughtTogether: true });
    expect(map[a.id]).toEqual([d.id]);
    expect(map[b.id]).toEqual([a.id]);
    // Off (the default): only what the merchant chose.
    expect(await crossSellMap(t.id, { oftenBoughtTogether: false })).toEqual({ [a.id]: [d.id] });
  });

  it("often bought together never pairs a bundle's own components from bundle orders", async () => {
    const { t, branch, a, b, c } = await setup("cs-bundle");
    const combo = await createProduct(t.id, { nameEn: "Combo", nameAr: "Combo", basePrice: "60", categoryId: a.categoryId });
    await updateProduct(t.id, combo.id, { isPublished: true });
    await setBundleComponents(t.id, combo.id, [{ productId: a.id, quantity: 1 }, { productId: b.id, quantity: 1 }], audit);
    // Two bundle orders, each with C on the side.
    for (let i = 0; i < 2; i++) await complete(t.id, (await placeOrder(t.id, order(branch.id, [combo.id, c.id]))).orderId);
    const together = await oftenBoughtTogether(t.id);
    expect(together[a.id] ?? []).not.toContain(b.id);
    expect(together[b.id] ?? []).not.toContain(a.id);
    // What was really chosen alongside the bundle still counts.
    expect(together[c.id]).toEqual(expect.arrayContaining([a.id, b.id]));
    expect(together[a.id]).toEqual([c.id]);
    expect(together[b.id]).toEqual([c.id]);
  });

  it("the cart suggests what its products suggest, minus what is in it, at most four", () => {
    expect(cartSuggestions({ x: ["y", "z"], y: ["x", "w", "v", "u", "t"] }, ["x", "y"])).toEqual(["z", "w", "v", "u"]);
    expect(cartSuggestions({}, ["x"])).toEqual([]);
  });

  it("a line added from a suggestion is recorded as cross-sell uptake", async () => {
    const { t, branch, a, b } = await setup("cs-origin");
    const res = await placeOrder(t.id, {
      ...order(branch.id, []),
      lines: [{ productId: a.id, quantity: 1, selectedOptionIds: [] }, { productId: b.id, quantity: 1, selectedOptionIds: [], origin: "cross_sell" as const }],
    });
    const rows = await withTenant(t.id, (tx) => tx.select().from(conversionEvents));
    expect(rows.map((r) => [r.kind, r.orderId, r.productId])).toEqual([["cross_sell_added", res.orderId, b.id]]);
  });
});

describe("conversion settings", () => {
  it("are all off by default and validated on save (audited)", async () => {
    const { t, a } = await setup("cs-settings");
    expect(await getConversionSettings(t.id)).toEqual(DEFAULT_CONVERSION_SETTINGS);
    await expect(updateConversionSettings(t.id, { postPurchase: { enabled: true } }, audit)).rejects.toBeInstanceOf(ConversionSettingsError);
    await expect(updateConversionSettings(t.id, { exitOffer: { enabled: true, couponCode: "NOPE12", messageEn: "x", messageAr: "س" } }, audit)).rejects.toBeInstanceOf(ConversionSettingsError);
    await expect(updateConversionSettings(t.id, { urgency: { lowStockThreshold: 0 } }, audit)).rejects.toBeInstanceOf(ConversionSettingsError);
    await createPromotion(t.id, { nameEn: "Stay", code: "STAY10", type: "percentage", value: "10", channels: ["web"], perCustomerLimit: 1 }, audit);
    const saved = await updateConversionSettings(t.id, {
      postPurchase: { enabled: true, productId: a.id },
      exitOffer: { enabled: true, couponCode: "stay10", messageEn: "Wait!", messageAr: "انتظر!" },
      urgency: { lowStockThreshold: 3 },
    }, audit);
    expect(saved.exitOffer.couponCode).toBe("STAY10");
    expect(await getConversionSettings(t.id)).toEqual(saved);
    expect(await actions(t.id)).toContain("conversion.settings_updated");
  });
});

describe("post-purchase offer (a new order linked to the first)", () => {
  async function withOffer(slug: string) {
    const s = await setup(slug);
    await updateConversionSettings(s.t.id, { postPurchase: { enabled: true, productId: s.c.id } }, audit);
    const first = await placeOrder(s.t.id, order(s.branch.id, [s.a.id], { fulfillmentType: "delivery", areaId: s.area.id, addressText: "12 Road 9" }));
    return { ...s, first };
  }

  it("is offered on a fresh pending web order and places a linked order riding its delivery", async () => {
    const { t, c, first } = await withOffer("pp-accept");
    const o = await getOrder(t.id, first.orderId);
    expect(await postPurchaseOfferFor(t.id, o)).toMatchObject({ productId: c.id, unitPrice: 10 });
    const linked = await acceptPostPurchaseOffer(t.id, first.statusToken, { fingerprint: emptyFingerprint() });
    const l = await getOrder(t.id, linked.orderId);
    // 10 of goods, below the area's 40 minimum, no second delivery fee.
    expect([l.deliveryFee, l.total, l.fulfillmentType, l.deliveryAddressText]).toEqual(["0.00", "10.00", "delivery", "12 Road 9"]);
    const [link] = await withTenant(t.id, (tx) => tx.select().from(orderLinks));
    expect([link.orderId, link.linkedOrderId, link.kind]).toEqual([first.orderId, linked.orderId, "post_purchase"]);
    expect((await withTenant(t.id, (tx) => tx.select().from(conversionEvents))).map((e) => e.kind)).toEqual(["post_purchase_accepted"]);
    expect(await actions(t.id)).toContain("conversion.post_purchase_accepted");
    // Once per order; the linked order offers nothing either.
    await expect(acceptPostPurchaseOffer(t.id, first.statusToken, { fingerprint: emptyFingerprint() })).rejects.toBeInstanceOf(OfferUnavailableError);
    expect(await postPurchaseOfferFor(t.id, l)).toBeNull();
  });

  it("applies the configured coupon through the engine", async () => {
    const { t, first } = await withOffer("pp-coupon");
    await createPromotion(t.id, { nameEn: "Half", code: "HALF50", type: "percentage", value: "50", channels: ["web"], perCustomerLimit: 1 }, audit);
    await updateConversionSettings(t.id, { postPurchase: { couponCode: "HALF50" } }, audit);
    const linked = await acceptPostPurchaseOffer(t.id, first.statusToken, { fingerprint: emptyFingerprint() });
    expect(linked.total).toBe(5);
  });

  it("is not offered when off, after 15 minutes, or once the first order moved on", async () => {
    const { t, first } = await withOffer("pp-window");
    const o = await getOrder(t.id, first.orderId);
    expect(await postPurchaseOfferFor(t.id, o, new Date(o.placedAt.getTime() + 16 * 60_000))).toBeNull();
    await withTenant(t.id, (tx) => tx.update(orders).set({ status: "confirmed" }).where(eq(orders.id, first.orderId)));
    expect(await postPurchaseOfferFor(t.id, await getOrder(t.id, first.orderId))).toBeNull();
    await expect(acceptPostPurchaseOffer(t.id, first.statusToken, { fingerprint: emptyFingerprint() })).rejects.toBeInstanceOf(OfferUnavailableError);
    await withTenant(t.id, (tx) => tx.update(orders).set({ status: "pending" }).where(eq(orders.id, first.orderId)));
    await updateConversionSettings(t.id, { postPurchase: { enabled: false } }, audit);
    expect(await postPurchaseOfferFor(t.id, await getOrder(t.id, first.orderId))).toBeNull();
  });
});

describe("post-purchase offer travels with the first order", () => {
  async function scheduledFirst(slug: string, inMinutes = 90) {
    const s = await setup(slug);
    await updateConversionSettings(s.t.id, { postPurchase: { enabled: true, productId: s.c.id } }, audit);
    const at = new Date(Date.now() + inMinutes * 60_000);
    at.setSeconds(0, 0);
    const first = await placeOrder(s.t.id, order(s.branch.id, [s.a.id], {
      fulfillmentType: "delivery", areaId: s.area.id, addressText: "12 Road 9", scheduledFor: at.toISOString(),
    }));
    return { ...s, first, at };
  }

  it("a scheduled first order: the linked order is scheduled for the same time, with the same fulfilment", async () => {
    const { t, first, at } = await scheduledFirst("pp-sched");
    const linked = await acceptPostPurchaseOffer(t.id, first.statusToken, { fingerprint: emptyFingerprint() });
    const l = await getOrder(t.id, linked.orderId);
    expect(l.scheduledFor?.toISOString()).toBe(at.toISOString());
    expect(l.fulfillmentType).toBe("delivery");
  });

  it("is not offered when the branch would refuse the linked order for the first order's time", async () => {
    const { t, first } = await scheduledFirst("pp-sched-late", 40);
    const o = await getOrder(t.id, first.orderId);
    expect(await postPurchaseOfferFor(t.id, o)).not.toBeNull();
    // 14 minutes later the slot is inside the 30-minute lead time.
    const later = new Date(o.placedAt.getTime() + 14 * 60_000);
    expect(await postPurchaseOfferFor(t.id, o, later)).toBeNull();
    await expect(acceptPostPurchaseOffer(t.id, first.statusToken, { fingerprint: emptyFingerprint(), now: later }))
      .rejects.toBeInstanceOf(OfferUnavailableError);
  });

  async function accepted(slug: string) {
    const s = await setup(slug);
    await updateConversionSettings(s.t.id, { postPurchase: { enabled: true, productId: s.c.id } }, audit);
    const first = await placeOrder(s.t.id, order(s.branch.id, [s.a.id], { fulfillmentType: "delivery", areaId: s.area.id, addressText: "12 Road 9" }));
    const linked = await acceptPostPurchaseOffer(s.t.id, first.statusToken, { fingerprint: emptyFingerprint() });
    return { ...s, first, linked };
  }

  it("cancelling the first order cancels the linked one", async () => {
    const { t, first, linked } = await accepted("pp-cancel");
    await cancelOrderByToken(t.id, first.statusToken);
    const l = await getOrder(t.id, linked.orderId);
    expect([l.status, l.cancelReason]).toEqual(["cancelled", "linked_order_cancelled"]);
  });

  it("rejecting the first order cancels the linked one, and a paid linked order follows the paid-cancel path", async () => {
    const { t, first, linked } = await accepted("pp-reject");
    const owner = await seedOwner(t.id);
    await markPaid(t.id, linked.orderId, owner);
    await transitionStatus(t.id, first.orderId, "rejected", owner, "out of area");
    const l = await getOrder(t.id, linked.orderId);
    // A paid order cancelled on this base keeps its payment record for a refund.
    expect([l.status, l.cancelReason, l.paymentStatus]).toEqual(["cancelled", "linked_order_cancelled", "paid"]);
    const events = (await withTenant(t.id, (tx) => tx.select().from(auditEvents))).filter((e) => e.entityId === linked.orderId);
    expect(events.map((e) => e.action)).toContain("order.status_changed");
  });

  it("each order says which order it travels with, for the dashboard", async () => {
    const { t, first, linked } = await accepted("pp-links");
    expect(await orderLinksFor(t.id, first.orderId)).toEqual({
      travelsWith: [{ orderId: linked.orderId, orderNumber: linked.orderNumber, role: "post_purchase" }],
    });
    expect(await orderLinksFor(t.id, linked.orderId)).toEqual({
      travelsWith: [{ orderId: first.orderId, orderNumber: first.orderNumber, role: "first" }],
    });
  });
});

describe("conversion tables RLS", () => {
  it("isolates related products, events and links per tenant and fails closed outside withTenant", async () => {
    const x = await setup("cs-rls-a");
    const y = await setup("cs-rls-b");
    await setRelatedProducts(x.t.id, x.a.id, [x.b.id], audit);
    expect((await withTenant(x.t.id, (tx) => tx.select().from(productRelated))).length).toBe(1);
    expect((await withTenant(y.t.id, (tx) => tx.select().from(productRelated))).length).toBe(0);
    expect((await db.select().from(productRelated)).length).toBe(0);
    expect((await db.select().from(conversionEvents)).length).toBe(0);
    expect((await db.select().from(orderLinks)).length).toBe(0);
    await expect(setRelatedProducts(y.t.id, x.a.id, [y.b.id], audit)).rejects.toBeInstanceOf(CrossSellError);
  });
});
