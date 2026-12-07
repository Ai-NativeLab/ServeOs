import { describe, it, expect } from "vitest";
import { describeOrderEdit, orderHistory } from "./edit-summary";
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

describe("orderHistory", () => {
  const at = (iso: string) => new Date(iso);
  const status = (id: string, iso: string, fromStatus: string | null, toStatus: string, reason: string | null = null) =>
    ({ id, createdAt: at(iso), fromStatus, toStatus, reason });
  const qtyTwo: OrderEditSnapshot = { ...base, items: [{ ...base.items[0], quantity: 2, lineTotal: "200.00" }], total: "228.00" };

  it("merges status changes and content edits into one timeline, oldest first", () => {
    const history = orderHistory(
      [
        status("s1", "2026-12-07T10:00:00Z", null, "pending"),
        status("s2", "2026-12-07T10:20:00Z", "pending", "confirmed"),
      ],
      [{ id: "e1", createdAt: at("2026-12-07T10:05:00Z"), editorName: "Mona", changes: { before: base, after: qtyTwo } }],
    );
    expect(history.map((h) => h.key)).toEqual(["s1", "e1", "s2"]);
    expect(history[0]).toMatchObject({ kind: "status", lines: ["pending"] });
    expect(history[1]).toMatchObject({ kind: "edit", lines: ["Edited by Mona", "Pizza: 1 → 2", "Total 114.00 → 228.00"] });
    expect(history[2]).toMatchObject({ kind: "status", lines: ["pending → confirmed"] });
    expect(history[1].at).toEqual(at("2026-12-07T10:05:00Z"));
  });

  it("names the reason of a status change, and puts a status change before an edit stamped the same instant", () => {
    const same = "2026-12-07T11:00:00Z";
    const history = orderHistory(
      [status("s1", same, "pending", "cancelled", "Cancelled by staff")],
      [{ id: "e1", createdAt: at(same), editorName: "Ali", changes: { before: base, after: qtyTwo } }],
    );
    expect(history.map((h) => h.key)).toEqual(["s1", "e1"]);
    expect(history[0].lines).toEqual(["pending → cancelled (Cancelled by staff)"]);
  });

  it("is empty for an order with no events", () => {
    expect(orderHistory([], [])).toEqual([]);
  });
});
