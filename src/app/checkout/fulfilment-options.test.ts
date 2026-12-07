import { describe, it, expect } from "vitest";
import { getCapabilities } from "@/server/verticals";
import { checkoutFulfilmentOptions, shippingQuote, type ShippingZoneOption } from "./fulfilment-options";

describe("checkoutFulfilmentOptions", () => {
  it("leaves the premises verticals exactly as they were while no zone exists", () => {
    for (const v of ["restaurant", "retail", "pharmacy", "timber"] as const) {
      expect(checkoutFulfilmentOptions(getCapabilities(v), 0), v).toEqual(["delivery", "pickup"]);
    }
  });

  it("adds shipping beside delivery and pickup for a retailer or pharmacy with a zone", () => {
    expect(checkoutFulfilmentOptions(getCapabilities("retail"), 1)).toEqual(["delivery", "pickup", "shipping"]);
    expect(checkoutFulfilmentOptions(getCapabilities("pharmacy"), 2)).toEqual(["delivery", "pickup", "shipping"]);
  });

  it("never offers shipping where the vertical does not ship, zones or not", () => {
    expect(checkoutFulfilmentOptions(getCapabilities("restaurant"), 3)).toEqual(["delivery", "pickup"]);
  });

  it("offers an online store shipping only — and nothing until a zone exists", () => {
    expect(checkoutFulfilmentOptions(getCapabilities("online_store"), 1)).toEqual(["shipping"]);
    expect(checkoutFulfilmentOptions(getCapabilities("online_store"), 0)).toEqual([]);
  });
});

describe("shippingQuote", () => {
  const zone: ShippingZoneOption = {
    id: "z1", nameEn: "Cairo", nameAr: "القاهرة", areas: ["Cairo"], fee: 50, freeShippingThreshold: 1000, etaMinDays: 1, etaMaxDays: 3,
  };

  it("quotes the zone fee, or free at the threshold — the same rule the server applies", () => {
    expect(shippingQuote(zone, 999)).toEqual({ fee: 50, free: false });
    expect(shippingQuote(zone, 1000)).toEqual({ fee: 0, free: true });
    expect(shippingQuote({ ...zone, freeShippingThreshold: null }, 5000)).toEqual({ fee: 50, free: false });
  });

  it("quotes nothing before a zone is chosen", () => {
    expect(shippingQuote(undefined, 500)).toEqual({ fee: 0, free: false });
  });
});
