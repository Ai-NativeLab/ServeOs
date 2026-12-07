import { describe, it, expect } from "vitest";
import { createI18n } from "@/lib/i18n";
import { courierSteps, orderTrackingView, ORDER_PAGE_TERMINAL } from "./order-tracking";

const en = createI18n("en");
const ar = createI18n("ar");
const shipment = { state: "active" as const, courier: "bosta" as const, trackingNumber: "5108002", trackingUrl: "https://bosta.co/tracking-shipments" };

describe("order page — courier tracking (S6)", () => {
  it("shows the courier, tracking number and link in the shopper's language", () => {
    expect(orderTrackingView(en, shipment)).toEqual({ courier: "Bosta", trackingNumber: "5108002", trackingUrl: "https://bosta.co/tracking-shipments" });
    expect(orderTrackingView(ar, { ...shipment, courier: "jnt" })?.courier).toBe("جي آند تي إكسبريس");
  });

  it("shows nothing without an active shipment, and never links a non-https URL", () => {
    expect(orderTrackingView(en, null)).toBeNull();
    expect(orderTrackingView(en, { ...shipment, state: "cancelled" })).toBeNull();
    expect(orderTrackingView(en, { ...shipment, trackingUrl: "javascript:alert(1)" })?.trackingUrl).toBeNull();
  });

  it("follows the courier's states for a sent order and leaves every other order's steps alone", () => {
    expect(courierSteps({ fulfillmentType: "shipping", status: "in_delivery" }, { state: "active" })).toEqual(
      ["pending", "confirmed", "preparing", "ready", "awaiting_pickup", "in_delivery", "delivered"]);
    expect(courierSteps({ fulfillmentType: "shipping", status: "returning" }, { state: "active" })?.slice(-2)).toEqual(["returning", "returned"]);
    expect(courierSteps({ fulfillmentType: "shipping", status: "ready" }, null)).toBeNull();
    expect(courierSteps({ fulfillmentType: "delivery", status: "ready" }, { state: "active" })).toBeNull();
    expect(ORDER_PAGE_TERMINAL).toEqual(expect.arrayContaining(["completed", "rejected", "cancelled", "delivered", "returned"]));
  });

  it("every courier state has a label in both dictionaries", () => {
    for (const s of ["awaiting_pickup", "in_delivery", "delivered", "returning", "returned"]) {
      expect(en.t(`status.${s}` as never)).not.toBe(`status.${s}`);
      expect(ar.t(`status.${s}` as never)).not.toBe(`status.${s}`);
    }
  });
});
