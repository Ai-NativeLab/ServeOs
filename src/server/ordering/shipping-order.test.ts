import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { registerTenant } from "@/server/onboarding";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { createShippingZone, updateShippingZone, ShippingNotAvailableError } from "@/server/shipping";
import type { VerticalId } from "@/server/verticals";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeOrderTotals } from "@/lib/order-totals";
import { placeOrder, getOrder, type PlaceOrderInput } from "./service";
import { orders } from "./schema";
import { AreaNotShippedError, FulfilmentNotOfferedError, InvalidShippingAddressError, OrderValidationError } from "./errors";

const address = { governorate: "Giza", city: "Dokki", street: "12 Tahrir St", building: "Floor 3, Apt 7", landmark: "Next to the bank" };
const zone = {
  nameEn: "Cairo & Giza", nameAr: "القاهرة والجيزة", areas: ["Cairo", "Giza"],
  fee: "50", freeShippingThreshold: "1000", etaMinDays: 2, etaMaxDays: 4,
};

/** The path the S1 "done when" describes: register as an online store, publish a product, add a zone. */
async function onlineStore(slug: string) {
  await seedDefaultPlans();
  const { tenantId } = await registerTenant({
    restaurantName: "Nile Threads", slug, country: "EG", ownerName: "Mona",
    email: `${slug}@example.com`, password: "correcthorse", vertical: "online_store",
  });
  const [branch] = await withTenant(tenantId, (tx) => tx.select().from(branches).where(eq(branches.tenantId, tenantId)));
  const cat = await createCategory(tenantId, { nameEn: "Shirts", nameAr: "قمصان" });
  const shirt = await createProduct(tenantId, { nameEn: "Linen shirt", nameAr: "قميص كتان", basePrice: "400", categoryId: cat.id });
  await updateProduct(tenantId, shirt.id, { isPublished: true });
  const z = await createShippingZone(tenantId, zone);
  return { tenantId, branch, shirt, zone: z };
}

/** A premises tenant (retail by default) set up the way place-order.test.ts does. */
async function premisesTenant(slug: string, vertical: VerticalId = "retail") {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", vertical }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Things", nameAr: "أشياء" });
  const p = await createProduct(t.id, { nameEn: "Thing", nameAr: "شيء", basePrice: "100", categoryId: cat.id });
  await updateProduct(t.id, p.id, { isPublished: true });
  return { tenantId: t.id, branch, product: p };
}

const shipped = (branchId: string, productId: string, zoneId: string, extra: Partial<PlaceOrderInput> = {}): PlaceOrderInput => ({
  branchId, fulfillmentType: "shipping", customerName: "Ahmed", customerPhone: "01012345678",
  shippingZoneId: zoneId, shippingAddress: address,
  lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
  ...extra,
});

describe("placeOrder — shipping (S1)", () => {
  it("an online store receives an order shipped to an address, with the zone fee in the total", async () => {
    const { tenantId, branch, shirt, zone: z } = await onlineStore("ship-order");
    const res = await placeOrder(tenantId, shipped(branch.id, shirt.id, z.id));
    const order = await getOrder(tenantId, res.orderId);

    expect(order.fulfillmentType).toBe("shipping");
    expect(order.status).toBe("pending");
    expect(order.subtotal).toBe("400.00");
    expect(order.deliveryFee).toBe("50.00");
    // The fee rides in the delivery-fee slot of the one money function.
    const expected = computeOrderTotals(await getCheckoutPricing(tenantId), 400, 50);
    expect(Number(order.total)).toBeCloseTo(expected.total, 2);
    expect(res.total).toBe(Number(order.total));
    expect(order).toMatchObject({
      shippingZoneId: z.id, shippingZoneNameSnapshot: "Cairo & Giza",
      shippingEtaMinDays: 2, shippingEtaMaxDays: 4,
      shippingAddress: address,
      deliveryAreaNameSnapshot: "Giza",
      deliveryAddressText: "12 Tahrir St, Floor 3, Apt 7, Dokki, Giza (Next to the bank)",
      deliveryAreaId: null, scheduledFor: null,
    });
  });

  it("ships free once the merchandise subtotal reaches the zone's threshold", async () => {
    const { tenantId, branch, shirt, zone: z } = await onlineStore("ship-free");
    const res = await placeOrder(tenantId, { ...shipped(branch.id, shirt.id, z.id), lines: [{ productId: shirt.id, quantity: 3, selectedOptionIds: [] }] });
    expect((await getOrder(tenantId, res.orderId)).deliveryFee).toBe("0.00");
  });

  it("matches the governorate however it is cased, and records the zone's own spelling", async () => {
    const { tenantId, branch, shirt, zone: z } = await onlineStore("ship-case");
    const res = await placeOrder(tenantId, shipped(branch.id, shirt.id, z.id, { shippingAddress: { ...address, governorate: "  giza " } }));
    const order = await getOrder(tenantId, res.orderId);
    expect(order.shippingAddress?.governorate).toBe("Giza");
    expect(order.deliveryAreaNameSnapshot).toBe("Giza");
  });

  it("agrees with the total the checkout displayed", async () => {
    const { tenantId, branch, shirt, zone: z } = await onlineStore("ship-expected");
    const first = await placeOrder(tenantId, shipped(branch.id, shirt.id, z.id));
    await expect(placeOrder(tenantId, shipped(branch.id, shirt.id, z.id, { expectedTotal: first.total }))).resolves.toBeTruthy();
  });

  it("refuses a governorate the zone does not cover", async () => {
    const { tenantId, branch, shirt, zone: z } = await onlineStore("ship-outside");
    await expect(placeOrder(tenantId, shipped(branch.id, shirt.id, z.id, { shippingAddress: { ...address, governorate: "Aswan" } })))
      .rejects.toBeInstanceOf(AreaNotShippedError);
  });

  it("refuses an inactive, unknown or malformed zone", async () => {
    const { tenantId, branch, shirt, zone: z } = await onlineStore("ship-inactive");
    await expect(placeOrder(tenantId, shipped(branch.id, shirt.id, "00000000-0000-4000-8000-000000000000"))).rejects.toBeInstanceOf(ShippingNotAvailableError);
    await expect(placeOrder(tenantId, shipped(branch.id, shirt.id, "not-a-uuid"))).rejects.toBeInstanceOf(ShippingNotAvailableError);
    await expect(placeOrder(tenantId, shipped(branch.id, shirt.id, ""))).rejects.toBeInstanceOf(ShippingNotAvailableError);
    await updateShippingZone(tenantId, z.id, { isActive: false });
    await expect(placeOrder(tenantId, shipped(branch.id, shirt.id, z.id))).rejects.toBeInstanceOf(ShippingNotAvailableError);
  });

  it("refuses another tenant's zone", async () => {
    const a = await onlineStore("ship-zone-a");
    const b = await onlineStore("ship-zone-b");
    await expect(placeOrder(b.tenantId, shipped(b.branch.id, b.shirt.id, a.zone.id))).rejects.toBeInstanceOf(ShippingNotAvailableError);
  });

  it.each([
    ["no street", { street: "  " }],
    ["no city", { city: "" }],
    ["no governorate", { governorate: "" }],
    ["an overlong street", { street: "x".repeat(301) }],
  ])("refuses an address with %s", async (_label, patch) => {
    const { tenantId, branch, shirt, zone: z } = await onlineStore(`ship-addr-${Math.random().toString(36).slice(2, 8)}`);
    await expect(placeOrder(tenantId, shipped(branch.id, shirt.id, z.id, { shippingAddress: { ...address, ...patch } })))
      .rejects.toBeInstanceOf(InvalidShippingAddressError);
  });

  it("refuses a shipped order with no address at all", async () => {
    const { tenantId, branch, shirt, zone: z } = await onlineStore("ship-noaddr");
    await expect(placeOrder(tenantId, shipped(branch.id, shirt.id, z.id, { shippingAddress: undefined })))
      .rejects.toBeInstanceOf(InvalidShippingAddressError);
  });

  it("does not schedule a shipped order — it ships, it is not timed to a slot", async () => {
    const { tenantId, branch, shirt, zone: z } = await onlineStore("ship-sched");
    await expect(placeOrder(tenantId, shipped(branch.id, shirt.id, z.id, { scheduledFor: new Date(Date.now() + 3 * 3600_000).toISOString() })))
      .rejects.toBeInstanceOf(OrderValidationError);
  });

  it("is refused while the store is paused", async () => {
    const { tenantId, branch, shirt, zone: z } = await onlineStore("ship-paused");
    await updateBranchOrdering(tenantId, branch.id, { acceptingOrders: false });
    await expect(placeOrder(tenantId, shipped(branch.id, shirt.id, z.id))).rejects.toMatchObject({ code: "branch_not_accepting_orders" });
  });

  it("refuses pickup and branch delivery on the web for a store without premises", async () => {
    const { tenantId, branch, shirt } = await onlineStore("ship-nopickup");
    for (const fulfillmentType of ["pickup", "delivery"] as const) {
      await expect(placeOrder(tenantId, {
        branchId: branch.id, fulfillmentType, customerName: "Ahmed", customerPhone: "01012345678",
        lines: [{ productId: shirt.id, quantity: 1, selectedOptionIds: [] }],
      })).rejects.toBeInstanceOf(FulfilmentNotOfferedError);
    }
  });

  it("refuses pickup and branch delivery on every channel for a store without premises", async () => {
    const { tenantId, branch, shirt } = await onlineStore("ship-nopickup-any");
    for (const channel of ["whatsapp", "pos"] as const) {
      for (const fulfillmentType of ["pickup", "delivery"] as const) {
        await expect(placeOrder(tenantId, {
          branchId: branch.id, fulfillmentType, customerName: "Ahmed", customerPhone: "01012345678", channel,
          lines: [{ productId: shirt.id, quantity: 1, selectedOptionIds: [] }],
        })).rejects.toBeInstanceOf(FulfilmentNotOfferedError);
      }
    }
    expect(await withTenant(tenantId, (tx) => tx.select().from(orders))).toHaveLength(0);
  });

  it("is refused for a vertical without the shipping capability", async () => {
    const { tenantId, branch, product } = await premisesTenant("ship-restaurant", "restaurant");
    await expect(placeOrder(tenantId, shipped(branch.id, product.id, "00000000-0000-4000-8000-000000000000")))
      .rejects.toBeInstanceOf(ShippingNotAvailableError);
  });

  it("works beside pickup for a retailer with a zone, leaving pickup untouched", async () => {
    const { tenantId, branch, product } = await premisesTenant("ship-retail");
    const z = await createShippingZone(tenantId, zone);
    const s = await placeOrder(tenantId, shipped(branch.id, product.id, z.id));
    expect((await getOrder(tenantId, s.orderId)).fulfillmentType).toBe("shipping");
    const p = await placeOrder(tenantId, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Ahmed", customerPhone: "01012345678",
      lines: [{ productId: product.id, quantity: 1, selectedOptionIds: [] }],
    });
    const pickup = await getOrder(tenantId, p.orderId);
    expect(pickup).toMatchObject({ fulfillmentType: "pickup", deliveryFee: "0.00", shippingZoneId: null, shippingAddress: null });
  });

  it("ships outside a retailer's opening hours — only the pause switch stops a shipped order", async () => {
    const { tenantId, branch, product } = await premisesTenant("ship-afterhours");
    const z = await createShippingZone(tenantId, zone);
    // Open 10:00–11:00 every day; 03:00 Cairo time is closed.
    await updateBranchOrdering(tenantId, branch.id, {
      openingHours: Array.from({ length: 7 }, (_, day) => ({ day, open: "10:00", close: "11:00", closed: false })),
    });
    const night = new Date("2026-12-09T01:00:00Z");
    await expect(placeOrder(tenantId, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Ahmed", customerPhone: "01012345678",
      lines: [{ productId: product.id, quantity: 1, selectedOptionIds: [] }], now: night,
    })).rejects.toMatchObject({ code: "branch_not_accepting_orders" });
    await expect(placeOrder(tenantId, shipped(branch.id, product.id, z.id, { now: night }))).resolves.toBeTruthy();

    await updateBranchOrdering(tenantId, branch.id, { acceptingOrders: false });
    await expect(placeOrder(tenantId, shipped(branch.id, product.id, z.id, { now: night })))
      .rejects.toMatchObject({ code: "branch_not_accepting_orders" });
  });
});
