import { describe, it, expect } from "vitest";
import { tierChips, quantityTiersByProduct } from "./quantity-tiers";
import type { PromotionRule } from "@/lib/promotion-rules";

describe("quantity tier chips (conversion spec §2)", () => {
  it("shows each tier's per-unit price and marks the one the quantity reaches", () => {
    const tiers = [{ minQuantity: 2, kind: "percent" as const, value: "10" }, { minQuantity: 3, kind: "percent" as const, value: "15" }];
    expect(tierChips(tiers, 100, 1)).toEqual([
      { minQuantity: 2, percent: 10, unitPrice: 90, active: false },
      { minQuantity: 3, percent: 15, unitPrice: 85, active: false },
    ]);
    expect(tierChips(tiers, 100, 4).map((c) => c.active)).toEqual([false, true]);
  });

  it("an amount-off tier is a unit price; percents round half up in piastres", () => {
    expect(tierChips([{ minQuantity: 2, kind: "amount_off", value: "10" }], 120, 2)).toEqual([
      { minQuantity: 2, percent: null, unitPrice: 110, active: true },
    ]);
    expect(tierChips([{ minQuantity: 2, kind: "percent", value: "12.5" }], 10.05, 1)[0].unitPrice).toBe(8.79);
  });

  it("collects the live tiers per product from the served rules", () => {
    const rule: PromotionRule = {
      id: "r1", nameEn: "Q", nameAr: "", code: null, type: "quantity_tiers", value: null, buyQuantity: null, getQuantity: null,
      productIds: ["a", "b"], getProductIds: null, branchIds: null, channels: ["web"], minSubtotal: null, startsAt: null,
      endsAt: null, schedule: null, status: "active", usageLimit: null, usageCount: 0, perCustomerLimit: null,
      tiers: [{ minQuantity: 2, kind: "percent", value: "10" }],
    };
    const ctx = { now: new Date("2026-12-07T10:00:00Z"), timeZone: "Africa/Cairo", channel: "web" as const, branchId: "b" };
    expect(Object.keys(quantityTiersByProduct([rule], ctx)).sort()).toEqual(["a", "b"]);
    expect(quantityTiersByProduct([{ ...rule, channels: ["pos"] }], ctx)).toEqual({});
  });
});
