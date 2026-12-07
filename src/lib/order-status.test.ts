import { describe, it, expect } from "vitest";
import { orderStatusMeta, shopperStatusKey } from "./order-status";

describe("orderStatusMeta", () => {
  it("maps known statuses to a label and brand badge class", () => {
    expect(orderStatusMeta("pending").label).toBe("Pending");
    expect(orderStatusMeta("pending").badgeClass).toContain("status-pending");
    expect(orderStatusMeta("ready").badgeClass).toContain("status-ready");
    expect(orderStatusMeta("out_for_delivery").label).toBe("Out for delivery");
    expect(orderStatusMeta("cancelled").badgeClass).toContain("status-danger");
  });

  it("falls back gracefully for an unknown status", () => {
    expect(orderStatusMeta("mystery" as never).label).toBe("mystery");
    expect(orderStatusMeta("mystery" as never).badgeClass).toContain("status-completed");
  });

  it("applies vertical overrides to preparing/ready labels only", () => {
    expect(orderStatusMeta("preparing", { preparing: "Being packed" }).label).toBe("Being packed");
    expect(orderStatusMeta("ready", { ready: "Ready for collection" }).label).toBe("Ready for collection");
    expect(orderStatusMeta("pending", { preparing: "Being packed" }).label).toBe("Pending");
    expect(orderStatusMeta("preparing").label).toBe("Preparing"); // no overrides = unchanged
  });
});

describe("a shipped order that has left the store (S1)", () => {
  it("is 'Shipped' on the dashboard badge, keeping the delivery badge colour", () => {
    const meta = orderStatusMeta("out_for_delivery", undefined, "shipping");
    expect(meta.label).toBe("Shipped");
    expect(meta.badgeClass).toBe(orderStatusMeta("out_for_delivery").badgeClass);
  });

  it("stays 'Out for delivery' for a delivered order and when the fulfilment is not given", () => {
    expect(orderStatusMeta("out_for_delivery", undefined, "delivery").label).toBe("Out for delivery");
    expect(orderStatusMeta("out_for_delivery").label).toBe("Out for delivery");
  });

  it("reads the shopper's 'Shipped' wording, in both languages through one key", () => {
    expect(shopperStatusKey("out_for_delivery", "shipping")).toBe("status.shipped");
    expect(shopperStatusKey("out_for_delivery", "delivery")).toBe("status.out_for_delivery");
    expect(shopperStatusKey("out_for_delivery")).toBe("status.out_for_delivery");
    expect(shopperStatusKey("ready", "shipping")).toBe("status.ready");
  });

  it("has no shopper key for a status it does not know", () => {
    expect(shopperStatusKey("mystery")).toBeNull();
  });
});


describe("courier states (S6)", () => {
  it("have dashboard labels and shopper keys in both dictionaries", () => {
    expect(orderStatusMeta("awaiting_pickup").label).toBe("Awaiting courier pickup");
    expect(orderStatusMeta("in_delivery").label).toBe("With courier");
    expect(orderStatusMeta("delivered").badgeClass).toContain("status-completed");
    expect(orderStatusMeta("returned").badgeClass).toContain("status-danger");
    for (const s of ["awaiting_pickup", "in_delivery", "delivered", "returning", "returned"]) {
      expect(shopperStatusKey(s, "shipping")).toBe(`status.${s}`);
    }
  });
});
