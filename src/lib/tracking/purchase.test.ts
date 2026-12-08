import { describe, it, expect } from "vitest";
import { purchaseFromOrder, browserSendsPurchase, claimPurchaseReport } from "./purchase";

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

describe("purchaseFromOrder ids", () => {
  it("identifies a variant line by its variant id — the id the catalog feeds list", () => {
    const p = purchaseFromOrder({
      id: "o1", total: "160",
      items: [
        { productId: "shirt", variantId: "shirt-small", nameEn: "Shirt", quantity: 2, lineTotal: "100" },
        { productId: "pizza", variantId: null, nameEn: "Pizza", quantity: 1, lineTotal: "60" },
      ],
    });
    expect(p.items.map((i) => i.id)).toEqual(["shirt-small", "pizza"]);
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

describe("claimPurchaseReport", () => {
  const storage = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
  };

  it("does not report, and does not mark the order as reported, before consent", () => {
    const s = storage();
    expect(claimPurchaseReport(s, "o1", null)).toBe(false);
    expect(claimPurchaseReport(s, "o1", "denied")).toBe(false);
    expect(s.m.size).toBe(0);
    // Accepting later on the same page still reports it.
    expect(claimPurchaseReport(s, "o1", "granted")).toBe(true);
  });

  it("reports once per order per browser after consent", () => {
    const s = storage();
    expect(claimPurchaseReport(s, "o1", "granted")).toBe(true);
    expect(claimPurchaseReport(s, "o1", "granted")).toBe(false);
    expect(claimPurchaseReport(s, "o2", "granted")).toBe(true);
  });

  it("still reports when storage is refused (the shared event id deduplicates)", () => {
    const refusing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    expect(claimPurchaseReport(refusing, "o1", "granted")).toBe(true);
    expect(claimPurchaseReport(null, "o1", "granted")).toBe(true);
  });
});
