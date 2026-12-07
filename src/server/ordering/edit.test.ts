import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { createProduct, updateProduct } from "@/server/catalog/service";
import { createDeliveryArea, updateDeliveryArea } from "@/server/branches/service";
import { setVatRate } from "@/server/tenancy/settings";
import { onHand } from "@/server/inventory/service";
import { seedFinishedGood } from "@/server/inventory/test-helpers";
import { computeOrderTotals } from "@/lib/order-totals";
import { placeOrder, getOrder, transitionStatus, markPaid, confirmOrderPayment } from "./service";
import { orderEditEvents, orders } from "./schema";
import { editOrder, getOrderEditability, isAnythingEditable, listOrderEdits } from "./edit";
import { OrderNotEditableError, OrderValidationError, OutOfStockError, AreaNotDeliverableError, OrderEditConflictError } from "./errors";
import { PaymentNeedsReverificationError } from "@/server/payments/offline";
import { seedOrderingTenant, type OrderingFixture } from "./test-helpers";

/** A second published product (Cola, 20.00) with 10 in stock at the branch. */
async function seedCola(f: OrderingFixture, stock = 10) {
  const cola = await createProduct(f.tenantId, { nameEn: "Cola", nameAr: "كولا", basePrice: "20.00", categoryId: f.categoryId });
  await updateProduct(f.tenantId, cola.id, { isPublished: true });
  const inv = await seedFinishedGood(f.tenantId, { branchId: f.branchId, productId: cola.id, onHand: stock });
  return { colaId: cola.id, ...inv };
}

async function place(f: OrderingFixture, lines: { productId: string; quantity: number }[], extra: Partial<Parameters<typeof placeOrder>[1]> = {}) {
  return placeOrder(f.tenantId, {
    branchId: f.branchId, fulfillmentType: "pickup", customerName: "Amira", customerPhone: "01012345678",
    lines: lines.map((l) => ({ ...l, selectedOptionIds: [] })), ...extra,
  });
}

const actorOf = (f: OrderingFixture) => ({ actorUserId: f.userId });
const itemOf = (o: Awaited<ReturnType<typeof getOrder>>, productId: string) => o.items.find((i) => i.productId === productId)!;

describe("editOrder — items", () => {
  it("changes a quantity and recomputes every total through order-totals", async () => {
    const f = await seedOrderingTenant("ed-qty");
    const o = await place(f, [{ productId: f.productId, quantity: 1 }]);
    const before = await getOrder(f.tenantId, o.orderId);
    expect(Number(before.total)).toBe(114);

    const { order, changed } = await editOrder(f.tenantId, o.orderId, {
      lines: [{ orderItemId: before.items[0].id, quantity: 3 }],
    }, actorOf(f));

    expect(changed).toBe(true);
    const expected = computeOrderTotals({ vatEnabled: true, vatRate: 14, pricesIncludeVat: false, serviceChargeRate: 0 }, 300, 0);
    expect(order.items).toHaveLength(1);
    expect(order.items[0].quantity).toBe(3);
    expect(Number(order.items[0].lineTotal)).toBe(300);
    expect(Number(order.subtotal)).toBe(expected.subtotal);
    expect(Number(order.vatAmount)).toBe(expected.vatAmount);
    expect(Number(order.total)).toBe(expected.total);
    expect(Number(order.total)).toBe(342);
    // The order row in the database, not just the returned object.
    expect(Number((await getOrder(f.tenantId, o.orderId)).total)).toBe(342);
  });

  it("removes a line and adds a new one priced from the live catalog", async () => {
    const f = await seedOrderingTenant("ed-addrm");
    const { colaId } = await seedCola(f);
    const o = await place(f, [{ productId: f.productId, quantity: 2 }, { productId: colaId, quantity: 1 }]);
    const before = await getOrder(f.tenantId, o.orderId);

    // Remove the cola; add a brand-new product.
    const tea = await createProduct(f.tenantId, { nameEn: "Tea", nameAr: "شاي", basePrice: "15.00", categoryId: f.categoryId });
    await updateProduct(f.tenantId, tea.id, { isPublished: true });
    const { order } = await editOrder(f.tenantId, o.orderId, {
      lines: [{ orderItemId: itemOf(before, colaId).id, quantity: 0 }],
      addLines: [{ productId: tea.id, quantity: 2, selectedOptionIds: [] }],
    }, actorOf(f));

    expect(order.items.map((i) => [i.nameEn, i.quantity, Number(i.lineTotal)]).sort()).toEqual([["Pizza", 2, 200], ["Tea", 2, 30]]);
    expect(Number(order.subtotal)).toBe(230);
    expect(Number(order.total)).toBe(262.2); // 230 + 14%
  });

  it("keeps the price the customer was quoted on a kept line, even after the catalog price changes", async () => {
    const f = await seedOrderingTenant("ed-quoted");
    const o = await place(f, [{ productId: f.productId, quantity: 1 }]);
    const before = await getOrder(f.tenantId, o.orderId);
    await updateProduct(f.tenantId, f.productId, { basePrice: "150.00" });

    const { order } = await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: before.items[0].id, quantity: 2 }] }, actorOf(f));
    expect(Number(order.items[0].lineTotal)).toBe(200); // 2 × the quoted 100, not 2 × 150
  });

  it("refuses to empty an order, an unknown line, a bad quantity and an unpublished product", async () => {
    const f = await seedOrderingTenant("ed-bad");
    const o = await place(f, [{ productId: f.productId, quantity: 1 }]);
    const before = await getOrder(f.tenantId, o.orderId);
    const itemId = before.items[0].id;
    const hidden = await createProduct(f.tenantId, { nameEn: "Hidden", nameAr: "مخفي", basePrice: "5.00", categoryId: f.categoryId });

    await expect(editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: itemId, quantity: 0 }] }, actorOf(f)))
      .rejects.toMatchObject({ code: "order_not_editable", reason: "empty" });
    await expect(editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: "00000000-0000-4000-8000-000000000000", quantity: 2 }] }, actorOf(f)))
      .rejects.toBeInstanceOf(OrderValidationError);
    for (const quantity of [-1, 1.5, Number.NaN, 100000]) {
      await expect(editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: itemId, quantity }] }, actorOf(f)))
        .rejects.toBeInstanceOf(OrderValidationError);
    }
    await expect(editOrder(f.tenantId, o.orderId, { addLines: [{ productId: hidden.id, quantity: 1, selectedOptionIds: [] }] }, actorOf(f)))
      .rejects.toBeInstanceOf(OrderValidationError);

    const after = await getOrder(f.tenantId, o.orderId);
    expect(after.items).toHaveLength(1);
    expect(Number(after.total)).toBe(114);
  });
});

describe("editOrder — stock", () => {
  it("returns stock when a quantity drops, takes more when it rises, and returns all of it when the line is removed", async () => {
    const f = await seedOrderingTenant("ed-stock");
    const { colaId, itemId, locationId } = await seedCola(f, 10);
    const o = await place(f, [{ productId: f.productId, quantity: 1 }, { productId: colaId, quantity: 4 }]);
    expect(await onHand(f.tenantId, itemId, locationId)).toBe(6);
    const colaLine = itemOf(await getOrder(f.tenantId, o.orderId), colaId).id;

    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: colaLine, quantity: 1 }] }, actorOf(f));
    expect(await onHand(f.tenantId, itemId, locationId)).toBe(9);

    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: colaLine, quantity: 7 }] }, actorOf(f));
    expect(await onHand(f.tenantId, itemId, locationId)).toBe(3);

    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: colaLine, quantity: 0 }] }, actorOf(f));
    expect(await onHand(f.tenantId, itemId, locationId)).toBe(10);
  });

  it("deducts for an added line", async () => {
    const f = await seedOrderingTenant("ed-stock-add");
    const { colaId, itemId, locationId } = await seedCola(f, 10);
    const o = await place(f, [{ productId: f.productId, quantity: 1 }]);
    await editOrder(f.tenantId, o.orderId, { addLines: [{ productId: colaId, quantity: 3, selectedOptionIds: [] }] }, actorOf(f));
    expect(await onHand(f.tenantId, itemId, locationId)).toBe(7);
  });

  it("cancelling after edits restocks exactly what is still deducted — no more, no less", async () => {
    const f = await seedOrderingTenant("ed-stock-cancel");
    const { colaId, itemId, locationId } = await seedCola(f, 10);
    const o = await place(f, [{ productId: f.productId, quantity: 1 }, { productId: colaId, quantity: 4 }]);
    const colaLine = itemOf(await getOrder(f.tenantId, o.orderId), colaId).id;
    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: colaLine, quantity: 2 }] }, actorOf(f));
    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: colaLine, quantity: 5 }] }, actorOf(f));
    expect(await onHand(f.tenantId, itemId, locationId)).toBe(5);

    await transitionStatus(f.tenantId, o.orderId, "cancelled", f.userId, "test");
    expect(await onHand(f.tenantId, itemId, locationId)).toBe(10);
  });

  it("a recipe line: every ingredient moves with the quantity, and a cancel after edits restores all of it", async () => {
    const f = await seedOrderingTenant("ed-stock-recipe");
    const { seedRecipeProduct } = await import("@/server/inventory/test-helpers");
    const { itemIds, locationId } = await seedRecipeProduct(f.tenantId, {
      branchId: f.branchId, productId: f.productId,
      components: [{ nameEn: "Dough", qty: "2", uom: "each", onHand: 20 }, { nameEn: "Cheese", qty: "3", uom: "each", onHand: 30 }],
    });
    const [dough, cheese] = itemIds;
    const levels = async () => [await onHand(f.tenantId, dough, locationId), await onHand(f.tenantId, cheese, locationId)];
    const o = await place(f, [{ productId: f.productId, quantity: 1 }]);
    expect(await levels()).toEqual([18, 27]);
    const line = (await getOrder(f.tenantId, o.orderId)).items[0].id;

    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 4 }] }, actorOf(f));
    expect(await levels()).toEqual([12, 18]);
    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 2 }] }, actorOf(f));
    expect(await levels()).toEqual([16, 24]);

    await transitionStatus(f.tenantId, o.orderId, "cancelled", f.userId, "test");
    expect(await levels()).toEqual([20, 30]);
  });

  it("a variant line: stock moves on the variant's own item, not the product's", async () => {
    const f = await seedOrderingTenant("ed-stock-variant", { vertical: "retail" });
    const { upsertVariant } = await import("@/server/catalog/variants");
    const large = await upsertVariant(f.tenantId, f.productId, { nameEn: "Large", nameAr: "كبير", price: "120", stockQuantity: 10 });
    const small = await upsertVariant(f.tenantId, f.productId, { nameEn: "Small", nameAr: "صغير", price: "80", stockQuantity: 10 });
    const L = await seedFinishedGood(f.tenantId, { branchId: f.branchId, productId: f.productId, variantId: large.id, onHand: 10 });
    const S = await seedFinishedGood(f.tenantId, { branchId: f.branchId, productId: f.productId, variantId: small.id, onHand: 10 });
    const levels = async () => [await onHand(f.tenantId, L.itemId, L.locationId), await onHand(f.tenantId, S.itemId, S.locationId)];

    const o = await placeOrder(f.tenantId, {
      branchId: f.branchId, fulfillmentType: "pickup", customerName: "Amira", customerPhone: "01012345678",
      lines: [{ productId: f.productId, variantId: large.id, quantity: 2, selectedOptionIds: [] }],
    });
    expect(await levels()).toEqual([8, 10]);
    const line = (await getOrder(f.tenantId, o.orderId)).items[0].id;

    const { order } = await editOrder(f.tenantId, o.orderId, {
      lines: [{ orderItemId: line, quantity: 3 }],
      addLines: [{ productId: f.productId, variantId: small.id, quantity: 1, selectedOptionIds: [] }],
    }, actorOf(f));
    expect(await levels()).toEqual([7, 9]);
    expect(order.items.map((i) => [i.variantNameEn, i.quantity, Number(i.lineTotal)]).sort()).toEqual([["Large", 3, 360], ["Small", 1, 80]]);

    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 0 }] }, actorOf(f));
    expect(await levels()).toEqual([10, 9]);
  });

  it("uses the web order's own out-of-stock rule: a sold-out product cannot be added, even where the till may sell negative", async () => {
    // A restaurant: allowNegativeStock defaults to true, which is a TILL policy.
    // Web and WhatsApp checkout refuse a sold-out product regardless — so must an edit of such an order.
    const f = await seedOrderingTenant("ed-oos-add");
    const { products } = await import("@/server/catalog/schema");
    const soldOut = await createProduct(f.tenantId, { nameEn: "Soup", nameAr: "شوربة", basePrice: "30.00", categoryId: f.categoryId });
    await updateProduct(f.tenantId, soldOut.id, { isPublished: true });
    await withTenant(f.tenantId, (tx) => tx.update(products).set({ trackStock: true, stockQuantity: 0 }).where(eq(products.id, soldOut.id)));
    const o = await place(f, [{ productId: f.productId, quantity: 1 }]);
    await expect(placeOrder(f.tenantId, {
      branchId: f.branchId, fulfillmentType: "pickup", customerName: "A", customerPhone: "01012345678",
      lines: [{ productId: soldOut.id, quantity: 1, selectedOptionIds: [] }],
    })).rejects.toBeInstanceOf(OutOfStockError); // checkout's rule, for reference

    await expect(editOrder(f.tenantId, o.orderId, { addLines: [{ productId: soldOut.id, quantity: 1, selectedOptionIds: [] }] }, actorOf(f)))
      .rejects.toBeInstanceOf(OutOfStockError);
  });

  it("checks a raised quantity against the same rule; lowering one is always allowed", async () => {
    const f = await seedOrderingTenant("ed-oos-qty");
    const { products } = await import("@/server/catalog/schema");
    await withTenant(f.tenantId, (tx) => tx.update(products).set({ trackStock: true, stockQuantity: 5 }).where(eq(products.id, f.productId)));
    const o = await place(f, [{ productId: f.productId, quantity: 2 }]);
    const line = (await getOrder(f.tenantId, o.orderId)).items[0].id;
    await withTenant(f.tenantId, (tx) => tx.update(products).set({ stockQuantity: 0 }).where(eq(products.id, f.productId)));

    await expect(editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 3 }] }, actorOf(f)))
      .rejects.toBeInstanceOf(OutOfStockError);
    expect((await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 1 }] }, actorOf(f))).order.items[0].quantity).toBe(1);
  });

  it("rolls the whole edit back when the extra stock is not there", async () => {
    const f = await seedOrderingTenant("ed-stock-short", { vertical: "retail" });
    const { colaId, itemId, locationId } = await seedCola(f, 3);
    const o = await place(f, [{ productId: f.productId, quantity: 1 }, { productId: colaId, quantity: 2 }]);
    const before = await getOrder(f.tenantId, o.orderId);

    await expect(editOrder(f.tenantId, o.orderId, {
      lines: [{ orderItemId: itemOf(before, colaId).id, quantity: 9 }, { orderItemId: itemOf(before, f.productId).id, quantity: 5 }],
    }, actorOf(f))).rejects.toBeInstanceOf(OutOfStockError);

    const after = await getOrder(f.tenantId, o.orderId);
    expect(itemOf(after, colaId).quantity).toBe(2);
    expect(itemOf(after, f.productId).quantity).toBe(1);
    expect(after.total).toBe(before.total);
    expect(await onHand(f.tenantId, itemId, locationId)).toBe(1);
  });
});

async function seedAreas(f: OrderingFixture) {
  const maadi = await createDeliveryArea(f.tenantId, f.branchId, { nameEn: "Maadi", nameAr: "المعادي", deliveryFee: "25", minOrderAmount: "0" });
  const zamalek = await createDeliveryArea(f.tenantId, f.branchId, { nameEn: "Zamalek", nameAr: "الزمالك", deliveryFee: "40", minOrderAmount: "500" });
  return { maadi, zamalek };
}

describe("editOrder — fulfilment, area, address and note", () => {
  it("switching pickup to delivery adds the area's fee and requires an address", async () => {
    const f = await seedOrderingTenant("ed-f1");
    const { maadi } = await seedAreas(f);
    const o = await place(f, [{ productId: f.productId, quantity: 1 }]);

    await expect(editOrder(f.tenantId, o.orderId, { fulfillmentType: "delivery" }, actorOf(f))).rejects.toBeInstanceOf(AreaNotDeliverableError);
    await expect(editOrder(f.tenantId, o.orderId, { fulfillmentType: "delivery", areaId: maadi.id, addressText: "  " }, actorOf(f)))
      .rejects.toBeInstanceOf(OrderValidationError);

    const { order } = await editOrder(f.tenantId, o.orderId, { fulfillmentType: "delivery", areaId: maadi.id, addressText: " 12 Road 9 " }, actorOf(f));
    expect(order.fulfillmentType).toBe("delivery");
    expect(order.deliveryAreaId).toBe(maadi.id);
    expect(order.deliveryAreaNameSnapshot).toBe("Maadi");
    expect(order.deliveryAddressText).toBe("12 Road 9");
    expect(Number(order.deliveryFee)).toBe(25);
    expect(Number(order.total)).toBe(139); // 114 + 25
  });

  it("changing the area takes the new area's live fee; an unchanged area keeps the fee that was quoted", async () => {
    const f = await seedOrderingTenant("ed-f2");
    const { maadi, zamalek } = await seedAreas(f);
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { fulfillmentType: "delivery", areaId: maadi.id, addressText: "12 Road 9" });
    const before = await getOrder(f.tenantId, o.orderId);

    // The merchant raises Maadi's fee after the order was placed.
    await updateDeliveryArea(f.tenantId, maadi.id, { deliveryFee: "60" });
    const kept = await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: before.items[0].id, quantity: 2 }] }, actorOf(f));
    expect(Number(kept.order.deliveryFee)).toBe(25);
    expect(Number(kept.order.total)).toBe(253); // 228 + the quoted 25

    // Zamalek has a 500 minimum; a staff edit is not blocked by it (spec §8).
    const moved = await editOrder(f.tenantId, o.orderId, { areaId: zamalek.id }, actorOf(f));
    expect(moved.order.deliveryAreaNameSnapshot).toBe("Zamalek");
    expect(Number(moved.order.deliveryFee)).toBe(40);
    expect(Number(moved.order.total)).toBe(268);
  });

  it("refuses an inactive area and another branch's area", async () => {
    const f = await seedOrderingTenant("ed-f3");
    const { maadi, zamalek } = await seedAreas(f);
    const { createBranch } = await import("@/server/branches/service");
    const other = await createBranch(f.tenantId, { name: "Second" });
    const foreign = await createDeliveryArea(f.tenantId, other.id, { nameEn: "Far", nameAr: "بعيد", deliveryFee: "5", minOrderAmount: "0" });
    await updateDeliveryArea(f.tenantId, zamalek.id, { isActive: false });
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { fulfillmentType: "delivery", areaId: maadi.id, addressText: "x" });
    for (const areaId of [zamalek.id, foreign.id, "00000000-0000-4000-8000-000000000000"]) {
      await expect(editOrder(f.tenantId, o.orderId, { areaId }, actorOf(f))).rejects.toBeInstanceOf(AreaNotDeliverableError);
    }
    expect((await getOrder(f.tenantId, o.orderId)).deliveryAreaId).toBe(maadi.id);
  });

  it("switching delivery to pickup drops the fee, the area and the address", async () => {
    const f = await seedOrderingTenant("ed-f4");
    const { maadi } = await seedAreas(f);
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { fulfillmentType: "delivery", areaId: maadi.id, addressText: "12 Road 9" });
    const { order } = await editOrder(f.tenantId, o.orderId, { fulfillmentType: "pickup" }, actorOf(f));
    expect(order.fulfillmentType).toBe("pickup");
    expect([order.deliveryAreaId, order.deliveryAreaNameSnapshot, order.deliveryAddressText]).toEqual([null, null, null]);
    expect(Number(order.deliveryFee)).toBe(0);
    expect(Number(order.total)).toBe(114);
  });

  it("an address or note edit moves no money and no stock, even if tax settings changed since placement", async () => {
    const f = await seedOrderingTenant("ed-f5");
    const { maadi } = await seedAreas(f);
    const { colaId, itemId, locationId } = await seedCola(f, 10);
    const o = await place(f, [{ productId: colaId, quantity: 2 }], { fulfillmentType: "delivery", areaId: maadi.id, addressText: "12 Road 9", notes: "ring twice" });
    const before = await getOrder(f.tenantId, o.orderId);
    await setVatRate(f.tenantId, 5);

    const { order, changed } = await editOrder(f.tenantId, o.orderId, { addressText: "14 Road 9, flat 3", notes: "" }, actorOf(f));
    expect(changed).toBe(true);
    expect(order.deliveryAddressText).toBe("14 Road 9, flat 3");
    expect(order.notes).toBeNull();
    expect([order.subtotal, order.vatAmount, order.vatRateSnapshot, order.deliveryFee, order.total])
      .toEqual([before.subtotal, before.vatAmount, before.vatRateSnapshot, before.deliveryFee, before.total]);
    expect(await onHand(f.tenantId, itemId, locationId)).toBe(8);
  });
});

describe("editOrder — what is editable, and when", () => {
  it("priced content is editable only while pending; address and note until the order leaves", async () => {
    const f = await seedOrderingTenant("ed-r1");
    const { maadi } = await seedAreas(f);
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { fulfillmentType: "delivery", areaId: maadi.id, addressText: "12 Road 9" });
    const itemId = (await getOrder(f.tenantId, o.orderId)).items[0].id;
    const content = () => editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: itemId, quantity: 2 }] }, actorOf(f));
    const details = (n: number) => editOrder(f.tenantId, o.orderId, { addressText: `Flat ${n}`, notes: `note ${n}` }, actorOf(f));

    let n = 0;
    for (const status of ["confirmed", "preparing", "ready"] as const) {
      await transitionStatus(f.tenantId, o.orderId, status, f.userId);
      await expect(content()).rejects.toMatchObject({ code: "order_not_editable", reason: "status_content" });
      expect((await details(++n)).changed).toBe(true);
    }
    await transitionStatus(f.tenantId, o.orderId, "out_for_delivery", f.userId);
    await expect(details(++n)).rejects.toMatchObject({ reason: "status_details" });
    await transitionStatus(f.tenantId, o.orderId, "completed", f.userId);
    await expect(details(++n)).rejects.toMatchObject({ reason: "status_details" });
    await expect(content()).rejects.toMatchObject({ reason: "status_content" });

    const final = await getOrder(f.tenantId, o.orderId);
    expect(final.items[0].quantity).toBe(1);
    expect(final.deliveryAddressText).toBe("Flat 3");
  });

  it("is refused for cancelled and rejected orders", async () => {
    const f = await seedOrderingTenant("ed-r2");
    for (const status of ["cancelled", "rejected"] as const) {
      const o = await place(f, [{ productId: f.productId, quantity: 1 }], { notes: "x" });
      await transitionStatus(f.tenantId, o.orderId, status, f.userId);
      await expect(editOrder(f.tenantId, o.orderId, { notes: "y" }, actorOf(f))).rejects.toBeInstanceOf(OrderNotEditableError);
    }
  });

  it("a POS sale is never content-editable, although it sits in pending", async () => {
    const f = await seedOrderingTenant("ed-r3");
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { channel: "pos", customerPhone: "000000000", cashierUserId: f.userId });
    const itemId = (await getOrder(f.tenantId, o.orderId)).items[0].id;
    await expect(editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: itemId, quantity: 2 }] }, actorOf(f)))
      .rejects.toMatchObject({ reason: "pos_sale" });
  });

  it("a POS sale's address and note are not editable either — nothing on a till sale is edited here", async () => {
    const f = await seedOrderingTenant("ed-r3b");
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], {
      channel: "pos", customerPhone: "000000000", cashierUserId: f.userId, notes: "till note",
    });
    await expect(editOrder(f.tenantId, o.orderId, { notes: "changed" }, actorOf(f)))
      .rejects.toMatchObject({ code: "order_not_editable", reason: "pos_sale" });
    expect((await getOrder(f.tenantId, o.orderId)).notes).toBe("till note");

    const can = await getOrderEditability(f.tenantId, o.orderId);
    expect(can.details).toEqual({ allowed: false, reason: "pos_sale" });
    expect(can.content).toEqual({ allowed: false, reason: "pos_sale" });
    // What decides whether the order page shows "Edit order" at all.
    expect(isAnythingEditable(can)).toBe(false);
  });

  it("once payment is confirmed, an edit that would change the total is refused; one that does not is allowed", async () => {
    const f = await seedOrderingTenant("ed-r4");
    const tea = await createProduct(f.tenantId, { nameEn: "Tea", nameAr: "شاي", basePrice: "50.00", categoryId: f.categoryId });
    await updateProduct(f.tenantId, tea.id, { isPublished: true });
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { notes: "old" });
    await markPaid(f.tenantId, o.orderId, f.userId);
    const itemId = (await getOrder(f.tenantId, o.orderId)).items[0].id;

    await expect(editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: itemId, quantity: 2 }] }, actorOf(f)))
      .rejects.toMatchObject({ reason: "payment_confirmed" });
    expect((await getOrder(f.tenantId, o.orderId)).items[0].quantity).toBe(1);

    // Same total: swap one 100.00 pizza for two 50.00 teas.
    const swapped = await editOrder(f.tenantId, o.orderId, {
      lines: [{ orderItemId: itemId, quantity: 0 }], addLines: [{ productId: tea.id, quantity: 2, selectedOptionIds: [] }],
    }, actorOf(f));
    expect(swapped.order.items.map((i) => i.nameEn)).toEqual(["Tea"]);
    expect(Number(swapped.order.total)).toBe(114);
    // And the note is still free.
    expect((await editOrder(f.tenantId, o.orderId, { notes: "new" }, actorOf(f))).order.notes).toBe("new");
  });

  it("an unverified offline payment does not freeze the total", async () => {
    const f = await seedOrderingTenant("ed-r5");
    const { upsertOfflineMethod } = await import("@/server/payments/offline/methods");
    await upsertOfflineMethod(f.tenantId, { type: "vodafone_cash", label: "Vodafone Cash", enabled: true, payToDetail: "01000000000" });
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { paymentMethod: "vodafone_cash", paymentReference: "VF-1" });
    const itemId = (await getOrder(f.tenantId, o.orderId)).items[0].id;
    const { order } = await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: itemId, quantity: 2 }] }, actorOf(f));
    expect(order.paymentStatus).toBe("pending_verification");
    expect(Number(order.total)).toBe(228);
  });

  it("a live fiscal document freezes items and delivery entirely, even at an equal total; a rejected one does not", async () => {
    const f = await seedOrderingTenant("ed-r6");
    const { etaSubmissions } = await import("@/server/fiscal/schema");
    const tea = await createProduct(f.tenantId, { nameEn: "Tea", nameAr: "شاي", basePrice: "50.00", categoryId: f.categoryId });
    await updateProduct(f.tenantId, tea.id, { isPublished: true });
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { notes: "old" });
    const itemId = (await getOrder(f.tenantId, o.orderId)).items[0].id;
    const [doc] = await withTenant(f.tenantId, (tx) => tx.insert(etaSubmissions)
      .values({ tenantId: f.tenantId, docType: "e_receipt", orderId: o.orderId, status: "submitted" }).returning());
    const swap = {
      lines: [{ orderItemId: itemId, quantity: 0 }], addLines: [{ productId: tea.id, quantity: 2, selectedOptionIds: [] as string[] }],
    };

    await expect(editOrder(f.tenantId, o.orderId, swap, actorOf(f))).rejects.toMatchObject({ reason: "fiscal_issued" });
    await expect(editOrder(f.tenantId, o.orderId, { fulfillmentType: "delivery", areaId: (await seedAreas(f)).maadi.id, addressText: "x" }, actorOf(f)))
      .rejects.toMatchObject({ reason: "fiscal_issued" });
    expect((await editOrder(f.tenantId, o.orderId, { notes: "new" }, actorOf(f))).order.notes).toBe("new");

    await withTenant(f.tenantId, (tx) => tx.update(etaSubmissions).set({ status: "rejected" }).where(eq(etaSubmissions.id, doc.id)));
    expect((await editOrder(f.tenantId, o.orderId, swap, actorOf(f))).changed).toBe(true);
  });

  it("items of a prescription order cannot change, and a prescription-only product cannot be added by an edit", async () => {
    const f = await seedOrderingTenant("ed-r7", { vertical: "pharmacy" });
    const rx = await createProduct(f.tenantId, { nameEn: "Antibiotic", nameAr: "مضاد حيوي", basePrice: "80.00", categoryId: f.categoryId });
    await updateProduct(f.tenantId, rx.id, { isPublished: true });
    const { products } = await import("@/server/catalog/schema");
    await withTenant(f.tenantId, (tx) => tx.update(products).set({ requiresPrescription: true }).where(eq(products.id, rx.id)));
    const plain = await place(f, [{ productId: f.productId, quantity: 1 }]);
    await expect(editOrder(f.tenantId, plain.orderId, { addLines: [{ productId: rx.id, quantity: 1, selectedOptionIds: [] }] }, actorOf(f)))
      .rejects.toMatchObject({ reason: "prescription" });

    const reviewed = await place(f, [{ productId: f.productId, quantity: 1 }], { notes: "x" });
    await withTenant(f.tenantId, (tx) => tx.update(orders).set({ rxReviewStatus: "approved" }).where(eq(orders.id, reviewed.orderId)));
    const itemId = (await getOrder(f.tenantId, reviewed.orderId)).items[0].id;
    await expect(editOrder(f.tenantId, reviewed.orderId, { lines: [{ orderItemId: itemId, quantity: 2 }] }, actorOf(f)))
      .rejects.toMatchObject({ reason: "prescription" });
    expect((await editOrder(f.tenantId, reviewed.orderId, { notes: "y" }, actorOf(f))).order.notes).toBe("y");
  });

  it("cannot reach another tenant's order", async () => {
    const a = await seedOrderingTenant("ed-r8a");
    const b = await seedOrderingTenant("ed-r8b");
    const theirs = await place(b, [{ productId: b.productId, quantity: 1 }], { notes: "theirs" });
    await expect(editOrder(a.tenantId, theirs.orderId, { notes: "mine" }, actorOf(a))).rejects.toThrow(/not found/i);
    expect((await getOrder(b.tenantId, theirs.orderId)).notes).toBe("theirs");
  });
});

describe("editOrder — stale screens", () => {
  it("refuses an edit made from a screen loaded before another change, and hands back the fresh order", async () => {
    const f = await seedOrderingTenant("ed-stale");
    const o = await place(f, [{ productId: f.productId, quantity: 1 }]);
    const loaded = await getOrder(f.tenantId, o.orderId); // manager A opens the edit screen
    const line = loaded.items[0].id;

    // Manager B saves first.
    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 2 }], expectedUpdatedAt: loaded.updatedAt.toISOString() }, actorOf(f));

    // A's save, from the screen B's change made stale, is refused — not merged over B's.
    const stale = editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 5 }], expectedUpdatedAt: loaded.updatedAt.toISOString() }, actorOf(f));
    await expect(stale).rejects.toBeInstanceOf(OrderEditConflictError);
    const err = (await stale.catch((e: unknown) => e)) as OrderEditConflictError;
    expect(err.messageFor("en")).toMatch(/changed since you opened it/i);
    expect(err.current.items[0].quantity).toBe(2);
    expect(Number(err.current.total)).toBe(228);
    expect((await getOrder(f.tenantId, o.orderId)).items[0].quantity).toBe(2);
    expect(await listOrderEdits(f.tenantId, o.orderId)).toHaveLength(1);
  });

  it("a status change also makes the loaded screen stale", async () => {
    const f = await seedOrderingTenant("ed-stale2");
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { notes: "a" });
    const loaded = await getOrder(f.tenantId, o.orderId);
    await transitionStatus(f.tenantId, o.orderId, "confirmed", f.userId);
    await expect(editOrder(f.tenantId, o.orderId, { notes: "b", expectedUpdatedAt: loaded.updatedAt.toISOString() }, actorOf(f)))
      .rejects.toBeInstanceOf(OrderEditConflictError);
  });
});

describe("editOrder — the record", () => {
  it("writes one history row with the full before and after, and an audit event without customer data", async () => {
    const f = await seedOrderingTenant("ed-h1");
    const { maadi } = await seedAreas(f);
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { fulfillmentType: "delivery", areaId: maadi.id, addressText: "12 Secret Street" });
    const itemId = (await getOrder(f.tenantId, o.orderId)).items[0].id;

    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: itemId, quantity: 3 }], addressText: "99 Hidden Lane" }, actorOf(f));

    const edits = await listOrderEdits(f.tenantId, o.orderId);
    expect(edits).toHaveLength(1);
    expect(edits[0].editedByUserId).toBe(f.userId);
    expect(edits[0].editorName).toBe("Staff");
    expect(edits[0].changes.before).toMatchObject({
      total: "139.00", deliveryAddressText: "12 Secret Street", items: [{ id: itemId, quantity: 1, lineTotal: "100.00" }],
    });
    expect(edits[0].changes.after).toMatchObject({
      total: "367.00", deliveryAddressText: "99 Hidden Lane", items: [{ id: itemId, quantity: 3, lineTotal: "300.00" }],
    });

    const [event] = await withTenant(f.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.entityId, o.orderId), eq(auditEvents.action, "order.edited"))));
    expect(event.actorUserId).toBe(f.userId);
    expect(event.metadata).toMatchObject({
      changed: ["items", "deliveryAddressText"],
      before: { total: "139.00" }, after: { total: "367.00" },
      items: [{ orderItemId: itemId, productId: f.productId, before: 1, after: 3 }],
    });
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("Secret Street");
    expect(serialized).not.toContain("Hidden Lane");
  });

  it("an edit that changes nothing writes nothing", async () => {
    const f = await seedOrderingTenant("ed-h2");
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { notes: "same" });
    const before = await getOrder(f.tenantId, o.orderId);

    const res = await editOrder(f.tenantId, o.orderId, {
      lines: [{ orderItemId: before.items[0].id, quantity: 1 }], fulfillmentType: "pickup", notes: " same ",
    }, actorOf(f));

    expect(res.changed).toBe(false);
    expect(await listOrderEdits(f.tenantId, o.orderId)).toEqual([]);
    const audits = await withTenant(f.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.entityId, o.orderId), eq(auditEvents.action, "order.edited"))));
    expect(audits).toEqual([]);
    expect((await getOrder(f.tenantId, o.orderId)).updatedAt).toEqual(before.updatedAt);
    expect(await withTenant(f.tenantId, (tx) => tx.select().from(orderEditEvents))).toEqual([]);
  });
});

describe("editOrder — money matches placeOrder", () => {
  /** A trade customer (timber) with a 7.5% discount, 12% service charge and a delivery area. */
  async function tradeSetup(slug: string) {
    const f = await seedOrderingTenant(slug, { vertical: "timber" });
    const { registerCustomer } = await import("@/server/customers/service");
    const { customers } = await import("@/server/customers/schema");
    const { setServiceChargeRate } = await import("@/server/tenancy/settings");
    const me = await registerCustomer(f.tenantId, { name: "Yard Co", email: `${slug}@x.com`, password: "secret123" });
    await withTenant(f.tenantId, (tx) => tx.update(customers)
      .set({ tradeApproved: true, tradeDiscountPercent: "7.5" }).where(eq(customers.id, me.id)));
    await setServiceChargeRate(f.tenantId, 12);
    const small = await createProduct(f.tenantId, { nameEn: "Peg", nameAr: "وتد", basePrice: "10.10", categoryId: f.categoryId });
    await updateProduct(f.tenantId, small.id, { isPublished: true });
    const big = await createProduct(f.tenantId, { nameEn: "Board", nameAr: "لوح", basePrice: "989.90", categoryId: f.categoryId });
    await updateProduct(f.tenantId, big.id, { isPublished: true });
    const { maadi } = await seedAreas(f);
    const extra = { customerId: me.id, fulfillmentType: "delivery" as const, areaId: maadi.id, addressText: "Yard 4" };
    return { f, smallId: small.id, bigId: big.id, extra };
  }
  const money = (o: { subtotal: string; discountAmount: string; vatAmount: string; serviceChargeAmount: string | null; deliveryFee: string; total: string }) =>
    ({ subtotal: o.subtotal, discountAmount: o.discountAmount, vatAmount: o.vatAmount, serviceChargeAmount: o.serviceChargeAmount, deliveryFee: o.deliveryFee, total: o.total });

  it("recomputes the trade discount from the rule, as placeOrder does — not by scaling the rounded one", async () => {
    const { f, smallId, bigId, extra } = await tradeSetup("ed-m1");
    const o = await place(f, [{ productId: smallId, quantity: 1 }], extra);
    expect((await getOrder(f.tenantId, o.orderId)).discountAmount).toBe("0.76"); // 7.5% of 10.10

    const { order } = await editOrder(f.tenantId, o.orderId, { addLines: [{ productId: bigId, quantity: 1, selectedOptionIds: [] }] }, actorOf(f));
    expect(order.discountAmount).toBe("75.00"); // 7.5% of 1000.00 — scaling 0.76 gave 75.25

    const fresh = await place(f, [{ productId: smallId, quantity: 1 }, { productId: bigId, quantity: 1 }], extra);
    expect(money(order)).toEqual(money(await getOrder(f.tenantId, fresh.orderId)));
  });

  it("does not drift over repeated edits", async () => {
    const { f, smallId, extra } = await tradeSetup("ed-m2");
    const o = await place(f, [{ productId: smallId, quantity: 1 }], extra);
    const line = (await getOrder(f.tenantId, o.orderId)).items[0].id;
    for (const quantity of [3, 7, 2, 9]) {
      await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity }] }, actorOf(f));
    }
    const fresh = await place(f, [{ productId: smallId, quantity: 9 }], extra);
    expect(money(await getOrder(f.tenantId, o.orderId))).toEqual(money(await getOrder(f.tenantId, fresh.orderId)));
  });
});

describe("editOrder — the customer is told", () => {
  async function queued(tenantId: string, orderId: string) {
    const { whatsappStatusQueue } = await import("@/server/whatsapp/schema");
    return withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue).where(eq(whatsappStatusQueue.orderId, orderId)));
  }

  it("a WhatsApp order's customer gets a message with the new total when the items change", async () => {
    const f = await seedOrderingTenant("ed-wa1");
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { channel: "whatsapp", customerPhone: "+201012345678" });
    const line = (await getOrder(f.tenantId, o.orderId)).items[0].id;

    const { order } = await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 2 }] }, actorOf(f));
    expect(order.channel).toBe("whatsapp");
    expect(order.total).toBe("228.00");
    const rows = await queued(f.tenantId, o.orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0].waId).toBe("201012345678");
    expect(rows[0].body).toMatch(/#1/);
    expect(rows[0].body).toMatch(/228\.00/);
  });

  it("an address or note correction sends nothing; a web order gets no WhatsApp message", async () => {
    const f = await seedOrderingTenant("ed-wa2");
    const wa = await place(f, [{ productId: f.productId, quantity: 1 }], { channel: "whatsapp", customerPhone: "+201012345678", notes: "a" });
    await editOrder(f.tenantId, wa.orderId, { notes: "b" }, actorOf(f));
    expect(await queued(f.tenantId, wa.orderId)).toEqual([]);

    const web = await place(f, [{ productId: f.productId, quantity: 1 }]);
    const line = (await getOrder(f.tenantId, web.orderId)).items[0].id;
    await editOrder(f.tenantId, web.orderId, { lines: [{ orderItemId: line, quantity: 2 }] }, actorOf(f));
    expect(await queued(f.tenantId, web.orderId)).toEqual([]);
  });
});

describe("editOrder — an offline payment proof awaiting verification", () => {
  async function unverified(slug: string) {
    const f = await seedOrderingTenant(slug);
    const { upsertOfflineMethod } = await import("@/server/payments/offline/methods");
    await upsertOfflineMethod(f.tenantId, { type: "vodafone_cash", label: "Vodafone Cash", enabled: true, payToDetail: "01000000000" });
    const o = await place(f, [{ productId: f.productId, quantity: 1 }], { paymentMethod: "vodafone_cash", paymentReference: "VF-1" });
    const line = (await getOrder(f.tenantId, o.orderId)).items[0].id;
    return { f, o, line };
  }

  it("flags the payment for re-verification against the new total, and confirming requires saying the transfer was re-checked", async () => {
    const { f, o, line } = await unverified("ed-pv1");
    const { order } = await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 2 }] }, actorOf(f));
    expect(order.paymentProofTotal).toBe("114.00"); // what the customer's transfer was made for
    expect(order.total).toBe("228.00");

    await expect(confirmOrderPayment(f.tenantId, o.orderId, f.userId)).rejects.toBeInstanceOf(PaymentNeedsReverificationError);
    expect((await getOrder(f.tenantId, o.orderId)).paymentStatus).toBe("pending_verification");

    const paid = await confirmOrderPayment(f.tenantId, o.orderId, f.userId, undefined, { reverifiedTotal: true });
    expect(paid.paymentStatus).toBe("paid");
    expect(paid.paymentProofTotal).toBeNull();
  });

  it("rejecting the payment resolves the flag too", async () => {
    const { f, o, line } = await unverified("ed-pv3");
    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 2 }] }, actorOf(f));
    const { rejectOrderPayment } = await import("./service");
    await rejectOrderPayment(f.tenantId, o.orderId, f.userId, "no transfer");
    expect((await getOrder(f.tenantId, o.orderId)).paymentProofTotal).toBeNull();
  });

  it("keeps the ORIGINAL proof amount over several edits, and clears the flag if the total comes back to it", async () => {
    const { f, o, line } = await unverified("ed-pv2");
    await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 2 }] }, actorOf(f));
    expect((await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 3 }] }, actorOf(f))).order.paymentProofTotal).toBe("114.00");
    expect((await editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 1 }] }, actorOf(f))).order.paymentProofTotal).toBeNull();
    expect((await confirmOrderPayment(f.tenantId, o.orderId, f.userId)).paymentStatus).toBe("paid");
  });
});
