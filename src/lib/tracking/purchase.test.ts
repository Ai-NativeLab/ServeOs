import { describe, it, expect } from "vitest";
import { purchaseFromOrder, browserSendsPurchase } from "./purchase";

describe("purchaseFromOrder", () => {
  it("values the purchase at the order total and prices each line per unit", () => {
    expect(purchaseFromOrder({
      id: "o1", total: "236.50",
      items: [{ productId: "p1", nameEn: "Pizza", quantity: 2, lineTotal: "200.00" }, { productId: "p2", nameEn: "Cola", quantity: 3, lineTotal: "25.00" }],
    })).toEqual({
      orderId: "o1", value: 236.5,
      items: [{ id: "p1", name: "Pizza", price: 100, quantity: 2 }, { id: "p2", name: "Cola", price: 8.33, quantity: 3 }],
    });
  });
});

describe("browserSendsPurchase", () => {
  it("reports web orders at placement by default", () => {
    expect(browserSendsPurchase({ channel: "web", status: "pending" }, "placed")).toBe(true);
    expect(browserSendsPurchase({ channel: "pos", status: "completed" }, "placed")).toBe(false);
    expect(browserSendsPurchase({ channel: "whatsapp", status: "pending" }, "placed")).toBe(false);
  });
  it("with the completed trigger, waits for completion", () => {
    expect(browserSendsPurchase({ channel: "web", status: "pending" }, "completed")).toBe(false);
    expect(browserSendsPurchase({ channel: "web", status: "completed" }, "completed")).toBe(true);
  });
  it("never reports a cancelled or rejected order", () => {
    expect(browserSendsPurchase({ channel: "web", status: "cancelled" }, "placed")).toBe(false);
  });
});
