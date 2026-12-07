import { describe, it, expect } from "vitest";
import { parseBundleForm, parseRelatedForm, parseSettingsForm } from "./form";

const fd = (entries: [string, string][]) => {
  const f = new FormData();
  for (const [k, v] of entries) f.append(k, v);
  return f;
};

describe("conversion dashboard forms", () => {
  it("reads bundle rows, skipping blanks; product:variant pairs", () => {
    expect(parseBundleForm(fd([
      ["bundleProductId", "b"], ["component_0", "p1"], ["quantity_0", "2"], ["component_1", ""], ["component_2", "p2:v2"],
    ]))).toEqual({ bundleProductId: "b", components: [{ productId: "p1", variantId: null, quantity: 2 }, { productId: "p2", variantId: "v2", quantity: 1 }] });
  });

  it("reads related products", () => {
    expect(parseRelatedForm(fd([["productId", "a"], ["relatedIds", "b"], ["relatedIds", "c"]]))).toEqual({ productId: "a", relatedIds: ["b", "c"] });
  });

  it("reads each settings section; an unticked box is off", () => {
    expect(parseSettingsForm(fd([["section", "urgency"], ["lowStockThreshold", ""], ["recentOrders", "on"]]))).toEqual({
      urgency: { lowStockThreshold: null, lowStockShowCount: false, countdown: false, recentOrders: true, recentOrdersWindowHours: 48 },
    });
    expect(parseSettingsForm(fd([["section", "urgency"], ["lowStockThreshold", "5"], ["lowStockShowCount", "on"]])).urgency?.lowStockShowCount).toBe(true);
    expect(parseSettingsForm(fd([["section", "exitOffer"], ["couponCode", "STAY10"], ["messageEn", "Wait"], ["messageAr", "انتظر"]]))).toEqual({
      exitOffer: { enabled: false, couponCode: "STAY10", messageEn: "Wait", messageAr: "انتظر" },
    });
    expect(parseSettingsForm(fd([["section", "crossSell"], ["oftenBoughtTogether", "on"]]))).toEqual({ crossSell: { oftenBoughtTogether: true } });
  });
});
