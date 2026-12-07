import { describe, it, expect } from "vitest";
import { describeOrderEdit } from "./edit-summary";
import type { OrderEditSnapshot } from "./schema";

const base: OrderEditSnapshot = {
  fulfillmentType: "pickup", deliveryAreaId: null, deliveryAreaName: null, deliveryAddressText: null, notes: null,
  items: [{ id: "a", productId: "p1", variantId: null, nameEn: "Pizza", nameAr: "بيتزا", quantity: 1, lineTotal: "100.00" }],
  subtotal: "100.00", discountAmount: "0.00", serviceChargeAmount: null, vatAmount: "14.00", deliveryFee: "0.00", total: "114.00",
};

describe("describeOrderEdit", () => {
  it("lists quantity changes, added and removed items, and the total", () => {
    const after: OrderEditSnapshot = {
      ...base, total: "262.20",
      items: [
        { ...base.items[0], quantity: 2, lineTotal: "200.00" },
        { id: "b", productId: "p2", variantId: null, nameEn: "Tea", nameAr: "شاي", quantity: 2, lineTotal: "30.00" },
      ],
    };
    expect(describeOrderEdit({ before: base, after })).toEqual([
      "Pizza: 1 → 2", "Added 2 × Tea", "Total 114.00 → 262.20",
    ]);
    expect(describeOrderEdit({ before: after, after: base })).toEqual([
      "Pizza: 2 → 1", "Removed 2 × Tea", "Total 262.20 → 114.00",
    ]);
  });

  it("describes fulfilment, area, address and note changes without printing an unchanged total", () => {
    const after: OrderEditSnapshot = {
      ...base, fulfillmentType: "delivery", deliveryAreaId: "x", deliveryAreaName: "Maadi",
      deliveryAddressText: "12 Road 9", notes: "ring twice", deliveryFee: "25.00", total: "139.00",
    };
    expect(describeOrderEdit({ before: base, after })).toEqual([
      "Pickup → Delivery", "Delivery area: Maadi", "Delivery address changed", "Customer note changed", "Total 114.00 → 139.00",
    ]);
    expect(describeOrderEdit({ before: after, after: { ...after, deliveryAddressText: "14 Road 9" } })).toEqual(["Delivery address changed"]);
  });
});
