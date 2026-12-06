import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering, createDeliveryArea } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { orders } from "./schema";
import { placeOrder, getOrder, type PlaceOrderInput } from "./service";
import { OrderValidationError, OrderFieldTooLongError } from "./errors";
import { assertOrderFieldLengths } from "./field-limits";
import { ORDER_FIELD_LIMITS } from "@/lib/order-limits";

/**
 * #177 — `/api/orders` is public, unauthenticated and writes a row per call,
 * and `placeOrder` only checked that name and phone were non-empty: a
 * 20,000-character customerName was stored in full. Every free-text field now
 * carries a maximum, enforced in `placeOrder` so the web, POS and WhatsApp
 * paths all honour it. Over the maximum is REFUSED, never truncated.
 */

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Pizza", nameAr: "بيتزا" });
  const pizza = await createProduct(t.id, { nameEn: "Margherita", nameAr: "مارجريتا", basePrice: "100", categoryId: cat.id });
  await updateProduct(t.id, pizza.id, { isPublished: true });
  const area = await createDeliveryArea(t.id, branch.id, { nameEn: "Maadi", nameAr: "المعادي", deliveryFee: "25", minOrderAmount: "0" });
  const order = (over: Partial<PlaceOrderInput> = {}): PlaceOrderInput => ({
    branchId: branch.id, fulfillmentType: "pickup",
    customerName: "Ahmed", customerPhone: "01000000000",
    lines: [{ productId: pizza.id, quantity: 1, selectedOptionIds: [] }],
    ...over,
  });
  const orderCount = async () => (await withTenant(t.id, (tx) => tx.select({ id: orders.id }).from(orders))).length;
  return { t, area, order, orderCount };
}

describe("placeOrder field length bounds (#177)", () => {
  it("refuses a 20,000-character customerName instead of storing it", async () => {
    const { t, order, orderCount } = await setup("fl-name-big");
    const err = await placeOrder(t.id, order({ customerName: "A".repeat(20_000) })).catch((e) => e);
    expect(err).toBeInstanceOf(OrderValidationError);
    expect(err).toMatchObject({ code: "field_too_long", field: "customerName", max: 120 });
    expect(await orderCount()).toBe(0);
  });

  it("stores a customerName of exactly the maximum in full, and refuses one character more", async () => {
    const { t, order } = await setup("fl-name-edge");
    const res = await placeOrder(t.id, order({ customerName: "ب".repeat(120) }));
    expect((await getOrder(t.id, res.orderId)).customerName).toHaveLength(120);
    await expect(placeOrder(t.id, order({ customerName: "ب".repeat(121) })))
      .rejects.toMatchObject({ code: "field_too_long", field: "customerName" });
  });

  it("bounds notes at 500: the boundary is stored in full, one more is refused", async () => {
    const { t, order } = await setup("fl-notes");
    const res = await placeOrder(t.id, order({ notes: "n".repeat(500) }));
    expect((await getOrder(t.id, res.orderId)).notes).toHaveLength(500);
    await expect(placeOrder(t.id, order({ notes: "n".repeat(501) })))
      .rejects.toMatchObject({ code: "field_too_long", field: "notes", max: 500 });
  });

  it("bounds the delivery address at 500: the boundary is stored in full, one more is refused", async () => {
    const { t, area, order } = await setup("fl-addr");
    const delivery = (addressText: string) => order({ fulfillmentType: "delivery", areaId: area.id, addressText });
    const res = await placeOrder(t.id, delivery("s".repeat(500)));
    expect((await getOrder(t.id, res.orderId)).deliveryAddressText).toHaveLength(500);
    await expect(placeOrder(t.id, delivery("s".repeat(501))))
      .rejects.toMatchObject({ code: "field_too_long", field: "addressText", max: 500 });
  });

  it("refuses an over-long customerPhone as too long, before judging its format", async () => {
    const { t, order, orderCount } = await setup("fl-phone");
    await expect(placeOrder(t.id, order({ customerPhone: "0".repeat(41) })))
      .rejects.toMatchObject({ code: "field_too_long", field: "customerPhone", max: 40 });
    expect(await orderCount()).toBe(0);
  });

  it("measures what is stored: surrounding whitespace does not count against the maximum", async () => {
    const { t, order } = await setup("fl-trim");
    const res = await placeOrder(t.id, order({ customerName: `   ${"A".repeat(120)}   ` }));
    expect((await getOrder(t.id, res.orderId)).customerName).toHaveLength(120);
  });

  it.each(["pos", "whatsapp"] as const)("honours the same bounds on the %s channel", async (channel) => {
    const { t, order, orderCount } = await setup(`fl-${channel}`);
    await expect(placeOrder(t.id, order({ channel, notes: "n".repeat(501) })))
      .rejects.toMatchObject({ code: "field_too_long", field: "notes" });
    await expect(placeOrder(t.id, order({ channel, customerName: "A".repeat(121) })))
      .rejects.toMatchObject({ code: "field_too_long", field: "customerName" });
    expect(await orderCount()).toBe(0);
  });
});

describe("assertOrderFieldLengths", () => {
  const ok = { customerName: "A", customerPhone: "01000000000" };

  it.each(Object.entries(ORDER_FIELD_LIMITS).filter(([field]) => field !== "customerEmail"))(
    "accepts %s at exactly %d characters and refuses one more",
    (field, max) => {
      expect(() => assertOrderFieldLengths({ ...ok, [field]: "x".repeat(max) })).not.toThrow();
      let thrown: unknown;
      try { assertOrderFieldLengths({ ...ok, [field]: "x".repeat(max + 1) }); } catch (e) { thrown = e; }
      expect(thrown).toBeInstanceOf(OrderFieldTooLongError);
      expect(thrown).toMatchObject({ code: "field_too_long", field, max });
    },
  );

  it("leaves customerEmail to its own shape check — a non-EG tenant drops the field rather than refusing it", () => {
    expect(() => assertOrderFieldLengths({ ...ok, customerEmail: "x".repeat(10_000) } as never)).not.toThrow();
  });

  it("ignores absent optional fields", () => {
    expect(() => assertOrderFieldLengths({ ...ok, notes: undefined, addressText: undefined })).not.toThrow();
  });

  it("names the field and the maximum in both languages", () => {
    const err = new OrderFieldTooLongError("notes", 500);
    expect(err.messageFor("en")).toBe("Notes is too long — please keep it to 500 characters or fewer");
    expect(err.messageFor("ar")).toContain("الملاحظات");
    expect(err.messageFor("ar")).toContain("500");
  });
});
