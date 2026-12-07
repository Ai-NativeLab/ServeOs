import { describe, it, expect } from "vitest";
import { evaluatePromotions, allocateCents, type PromotionLine } from "./promotions";
import type { PromotionRule } from "./promotion-rules";

let seq = 0;
function rule(over: Partial<PromotionRule>): PromotionRule {
  seq += 1;
  return {
    id: over.id ?? `00000000-0000-0000-0000-${String(seq).padStart(12, "0")}`,
    nameEn: "P", nameAr: "ع", code: null, type: "percentage", value: "10",
    buyQuantity: null, getQuantity: null, productIds: null, getProductIds: null, branchIds: null,
    channels: ["web", "whatsapp", "pos"], minSubtotal: null, startsAt: null, endsAt: null, schedule: null,
    status: "active", usageLimit: null, usageCount: 0, perCustomerLimit: null,
    ...over,
  };
}
const line = (productId: string, unitPrice: number, quantity: number, lineTotal = Math.round(unitPrice * quantity * 100) / 100): PromotionLine =>
  ({ productId, unitPrice, quantity, lineTotal });
// Monday 2026-12-07 12:00 in Cairo.
const ctx = { now: new Date("2026-12-07T10:00:00Z"), timeZone: "Africa/Cairo", channel: "web" as const, branchId: "b1", deliveryFee: 0 };

describe("allocateCents (largest remainder)", () => {
  it("sums exactly to the total and favours the larger remainder, then the lower index", () => {
    expect(allocateCents(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocateCents(10, [333, 333, 334])).toEqual([3, 3, 4]);
    expect(allocateCents(0, [5, 5])).toEqual([0, 0]);
    expect(allocateCents(7, [0, 0])).toEqual([0, 0]);
  });
});

describe("evaluatePromotions — no rules", () => {
  it("changes nothing", () => {
    const r = evaluatePromotions([], [line("a", 100, 2)], ctx);
    expect(r).toMatchObject({ merchandiseSubtotal: 200, lineDiscounts: [0], deliveryDiscount: 0, discountTotal: 0, applied: [], coupon: null });
  });
});

describe("percentage and fixed", () => {
  it("rounds once per promotion and allocates across lines by remaining amount", () => {
    // 15% of 33.33 + 33.33 + 33.34 = 15.00 exactly; split 5.00 / 5.00 / 5.00.
    const r = evaluatePromotions([rule({ value: "15" })], [line("a", 33.33, 1), line("b", 33.33, 1), line("c", 33.34, 1)], ctx);
    expect(r.discountTotal).toBe(15);
    expect(r.lineDiscounts).toEqual([5, 5, 5]);
  });

  it("rounds half up in piastres", () => {
    // 12.5% of 10.05 = 1.25625 → 1.26
    const r = evaluatePromotions([rule({ value: "12.5" })], [line("a", 10.05, 1)], ctx);
    expect(r.discountTotal).toBe(1.26);
  });

  it("caps a fixed amount at what the eligible lines have left", () => {
    const r = evaluatePromotions([rule({ type: "fixed", value: "500" })], [line("a", 100, 1)], ctx);
    expect(r.lineDiscounts).toEqual([100]);
  });

  it("only touches lines in scope", () => {
    const r = evaluatePromotions([rule({ value: "50", productIds: ["b"] })], [line("a", 100, 1), line("b", 40, 1)], ctx);
    expect(r.lineDiscounts).toEqual([0, 20]);
  });

  it("starts from the line's own total, after its manual discount", () => {
    // 100 list, 30 off by hand → 70 left; 10% → 7.
    const r = evaluatePromotions([rule({ value: "10" })], [line("a", 100, 1, 70)], ctx);
    expect(r.lineDiscounts).toEqual([7]);
    expect(r.merchandiseSubtotal).toBe(70);
  });
});

describe("buy X get Y — cheapest-item rule", () => {
  it("same items: every X+Y units, the cheapest Y are rewarded", () => {
    // Buy 2 get 1 free over 3 × 50 and 2 × 30 (5 units) → 1 free, the cheapest (30).
    const r = evaluatePromotions(
      [rule({ type: "buy_x_get_y", buyQuantity: 2, getQuantity: 1, value: "100" })],
      [line("a", 50, 3), line("b", 30, 2)], ctx,
    );
    expect(r.lineDiscounts).toEqual([0, 30]);
  });

  it("same items: 6 units → 2 rewards, again the cheapest", () => {
    const r = evaluatePromotions(
      [rule({ type: "buy_x_get_y", buyQuantity: 2, getQuantity: 1, value: "100" })],
      [line("a", 50, 3), line("b", 30, 3)], ctx,
    );
    expect(r.lineDiscounts).toEqual([0, 60]);
  });

  it("a percentage reward rounds per unit", () => {
    const r = evaluatePromotions(
      [rule({ type: "buy_x_get_y", buyQuantity: 1, getQuantity: 1, value: "50" })],
      [line("a", 10.01, 2)], ctx,
    );
    expect(r.lineDiscounts).toEqual([5.01]);
  });

  it("different items: buy 2 of A, get 1 B free; never uses a unit as both", () => {
    const bxgy = rule({ type: "buy_x_get_y", buyQuantity: 2, getQuantity: 1, value: "100", productIds: ["a"], getProductIds: ["b"] });
    expect(evaluatePromotions([bxgy], [line("a", 80, 2), line("b", 25, 1)], ctx).lineDiscounts).toEqual([0, 25]);
    expect(evaluatePromotions([bxgy], [line("a", 80, 1), line("b", 25, 1)], ctx).lineDiscounts).toEqual([0, 0]);
    // 4 A → 2 rewards, but only one B in the cart.
    expect(evaluatePromotions([bxgy], [line("a", 80, 4), line("b", 25, 1)], ctx).lineDiscounts).toEqual([0, 25]);
  });

  it("different items overlapping: a reward unit does not count toward the buy", () => {
    // Buy 1 get 1 where both sets contain A: 1 × A alone cannot reward itself.
    const bxgy = rule({ type: "buy_x_get_y", buyQuantity: 1, getQuantity: 1, value: "100", productIds: ["a"], getProductIds: ["a"] });
    expect(evaluatePromotions([bxgy], [line("a", 10, 1)], ctx).lineDiscounts).toEqual([0]);
    expect(evaluatePromotions([bxgy], [line("a", 10, 2)], ctx).lineDiscounts).toEqual([10]);
  });
});

describe("buy X get Y — one offer per unit across rules (review #4)", () => {
  it("B1G1 and B2G1 on 3 × 100 give one unit away, not two", () => {
    const b1g1 = rule({ id: "00000000-0000-0000-0000-0000000000a1", type: "buy_x_get_y", buyQuantity: 1, getQuantity: 1, value: "100" });
    const b2g1 = rule({ id: "00000000-0000-0000-0000-0000000000a2", type: "buy_x_get_y", buyQuantity: 2, getQuantity: 1, value: "100" });
    const r = evaluatePromotions([b1g1, b2g1], [line("p", 100, 3)], ctx);
    expect(r.discountTotal).toBe(100);
    expect(r.applied).toHaveLength(1);
  });

  it("applies the offer worth most to the customer first, whatever the ids say", () => {
    // B2G1 at 100% (one free unit = 100) beats B1G1 at 50% (one half-price
    // unit on 3 units = 50); B2G1 takes all three units, so B1G1 gets none.
    const half = rule({ id: "00000000-0000-0000-0000-0000000000b1", type: "buy_x_get_y", buyQuantity: 1, getQuantity: 1, value: "50" });
    const free = rule({ id: "00000000-0000-0000-0000-0000000000b2", type: "buy_x_get_y", buyQuantity: 2, getQuantity: 1, value: "100" });
    const r = evaluatePromotions([half, free], [line("p", 100, 3)], ctx);
    expect(r.applied.map((a) => a.promotionId)).toEqual([free.id]);
    expect(r.discountTotal).toBe(100);
  });

  it("leaves units no offer used for the next one", () => {
    // 4 units: B1G1 uses two (one free), B2G1 cannot use the other two alone,
    // but a second B1G1 pass would — each rule applies once, on what is left.
    const b1g1 = rule({ id: "00000000-0000-0000-0000-0000000000c1", type: "buy_x_get_y", buyQuantity: 1, getQuantity: 1, value: "100" });
    const b1g1b = rule({ id: "00000000-0000-0000-0000-0000000000c2", type: "buy_x_get_y", buyQuantity: 1, getQuantity: 1, value: "100" });
    // Alone, B1G1 on 4 units gives 2 free; the copy then finds nothing left.
    const r = evaluatePromotions([b1g1, b1g1b], [line("p", 100, 4)], ctx);
    expect(r.discountTotal).toBe(200);
  });

  it("a buy-X-get-Y coupon only sees units the automatic offers did not use", () => {
    const auto = rule({ type: "buy_x_get_y", buyQuantity: 1, getQuantity: 1, value: "100" });
    const coupon = rule({ code: "BOGOCODE", type: "buy_x_get_y", buyQuantity: 1, getQuantity: 1, value: "100" });
    const r = evaluatePromotions([auto, coupon], [line("p", 100, 2)], { ...ctx, couponCode: "bogocode" });
    expect(r.discountTotal).toBe(100);
    expect(r.coupon).toEqual({ code: "BOGOCODE", status: "rejected", reason: "not_applicable" });
  });
});

describe("happy hour (weekly schedule, tenant timezone)", () => {
  it("applies inside the window and not outside", () => {
    const hh = rule({ value: "20", schedule: [{ days: [1], start: "12:00", end: "14:00" }] });
    expect(evaluatePromotions([hh], [line("a", 100, 1)], ctx).discountTotal).toBe(20);
    const later = { ...ctx, now: new Date("2026-12-07T13:00:00Z") }; // 15:00 Cairo
    expect(evaluatePromotions([hh], [line("a", 100, 1)], later).discountTotal).toBe(0);
  });
});

describe("thresholds", () => {
  it("applies an automatic offer only once the merchandise subtotal reaches the minimum", () => {
    const t = rule({ type: "fixed", value: "50", minSubtotal: "500.00" });
    expect(evaluatePromotions([t], [line("a", 499.99, 1)], ctx).discountTotal).toBe(0);
    expect(evaluatePromotions([t], [line("a", 500, 1)], ctx).discountTotal).toBe(50);
  });

  it("free delivery waives the fee and reports progress toward it", () => {
    const fd = rule({ type: "free_delivery", value: null, minSubtotal: "300" });
    const below = evaluatePromotions([fd], [line("a", 200, 1)], { ...ctx, deliveryFee: 25 });
    expect(below.deliveryDiscount).toBe(0);
    expect(below.freeDelivery).toEqual({ threshold: 300, remaining: 100 });
    const above = evaluatePromotions([fd], [line("a", 300, 1)], { ...ctx, deliveryFee: 25 });
    expect(above.deliveryDiscount).toBe(25);
    expect(above.lineDiscounts).toEqual([0]);
    expect(above.freeDelivery).toEqual({ threshold: 300, remaining: 0 });
  });

  it("measures the minimum before promotions, so an earlier offer cannot knock a later one out", () => {
    const pct = rule({ value: "50" });
    const thr = rule({ type: "fixed", value: "10", minSubtotal: "100" });
    const r = evaluatePromotions([pct, thr], [line("a", 100, 1)], ctx);
    expect(r.discountTotal).toBe(60);
  });
});

describe("stacking", () => {
  it("runs buy-X-get-Y, then percentage, then fixed, then the coupon — each on what is left", () => {
    const bx = rule({ type: "buy_x_get_y", buyQuantity: 1, getQuantity: 1, value: "100" });
    const pct = rule({ value: "10" });
    const fix = rule({ type: "fixed", value: "5" });
    const coupon = rule({ code: "SAVE", type: "fixed", value: "100" });
    // 2 × 50 = 100 → BOGO 50 → 10% of 50 = 5 → 5 fixed → coupon takes the last 40.
    const r = evaluatePromotions([coupon, fix, pct, bx], [line("a", 50, 2)], { ...ctx, couponCode: "save" });
    expect(r.applied.map((a) => a.type)).toEqual(["buy_x_get_y", "percentage", "fixed", "fixed"]);
    expect(r.applied.map((a) => a.lineDiscount)).toEqual([50, 5, 5, 40]);
    expect(r.lineDiscounts).toEqual([100]);
    expect(r.coupon).toEqual({ code: "SAVE", status: "applied" });
  });

  it("never discounts below zero", () => {
    const r = evaluatePromotions([rule({ value: "100" }), rule({ type: "fixed", value: "30" })], [line("a", 20, 1)], ctx);
    expect(r.lineDiscounts).toEqual([20]);
    expect(r.applied).toHaveLength(1);
  });

  it("ignores coupons nobody entered", () => {
    const r = evaluatePromotions([rule({ code: "HIDDEN", value: "50" })], [line("a", 100, 1)], ctx);
    expect(r.discountTotal).toBe(0);
  });
});

describe("coupon outcomes", () => {
  const reason = (rules: PromotionRule[], code: string, lines = [line("a", 100, 1)], c = ctx) => {
    const r = evaluatePromotions(rules, lines, { ...c, couponCode: code });
    return r.coupon?.status === "rejected" ? r.coupon.reason : r.coupon?.status;
  };
  it("names every refusal", () => {
    expect(reason([], "NOPE")).toBe("invalid");
    expect(reason([rule({ code: "P", status: "paused" })], "p")).toBe("invalid");
    expect(reason([rule({ code: "E", endsAt: "2026-12-01T00:00:00Z" })], "e")).toBe("expired");
    expect(reason([rule({ code: "S", startsAt: "2026-12-20T00:00:00Z" })], "s")).toBe("not_started");
    expect(reason([rule({ code: "X", usageLimit: 1, usageCount: 1 })], "x")).toBe("exhausted");
    expect(reason([rule({ code: "C", channels: ["pos"] })], "c")).toBe("not_applicable");
    expect(reason([rule({ code: "O", productIds: ["zzz"] })], "o")).toBe("not_applicable");
    expect(reason([rule({ code: "M", minSubtotal: "150" })], "m")).toBe("minimum_not_met");
    expect(reason([rule({ code: "F", type: "free_delivery", value: null })], "f")).toBe("not_applicable");
    expect(reason([rule({ code: "OK" })], "ok")).toBe("applied");
  });
  it("reports the minimum it was refused against", () => {
    const r = evaluatePromotions([rule({ code: "M", minSubtotal: "150" })], [line("a", 100, 1)], { ...ctx, couponCode: "M" });
    expect(r.coupon).toEqual({ code: "M", status: "rejected", reason: "minimum_not_met", minSubtotal: 150 });
  });
  it("a refused coupon gives nothing", () => {
    const r = evaluatePromotions([rule({ code: "M", minSubtotal: "150" })], [line("a", 100, 1)], { ...ctx, couponCode: "M" });
    expect(r.discountTotal).toBe(0);
    expect(r.applied).toEqual([]);
  });
});

describe("determinism", () => {
  it("gives the same answer whatever order the rules arrive in", () => {
    const rules = [rule({ value: "7" }), rule({ type: "fixed", value: "3.33" }), rule({ value: "11" })];
    const lines = [line("a", 19.99, 3), line("b", 7.25, 2), line("c", 0.99, 5)];
    const a = evaluatePromotions(rules, lines, ctx);
    const b = evaluatePromotions([...rules].reverse(), lines, ctx);
    expect(b).toEqual(a);
    expect(a.lineDiscounts.reduce((s, x) => Math.round((s + x) * 100) / 100, 0)).toBe(a.discountTotal);
  });
});

describe("evaluationFromClaims (replay, till wins)", () => {
  it("takes the till's amounts and clamps what cannot be honoured", async () => {
    const { evaluationFromClaims } = await import("./promotions");
    const claim = { promotionId: "p", code: "X", nameEn: "X", nameAr: "", type: "fixed" as const, lineAmounts: [30, 500], lineDiscount: 530, deliveryDiscount: 0 };
    const r = evaluationFromClaims([claim], [line("a", 100, 1), line("b", 40, 1)], 0);
    expect(r.lineDiscounts).toEqual([30, 40]);
    expect(r.applied[0].lineDiscount).toBe(70);
  });
});
