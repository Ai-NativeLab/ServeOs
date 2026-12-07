import { computeCartTotals, computeCheckoutTotals, type CartTotals, type CheckoutPricing } from "@shared/order-totals";
import type { PromotionEvaluation } from "@shared/promotions";
import type { PromotionRule } from "@shared/promotion-rules";

export type CartLine = {
  productId: string;
  variantId?: string;
  variantName?: string;
  name: string;
  quantity: number;
  selectedOptionIds: string[];
  unitPrice: number;
  discountAmount?: number;
  discountReason?: string;
  note?: string;
  /** A bundle line (conversion spec §1): only whole-cart offers reach it. */
  bundled?: boolean;
};

export function lineKey(l: { productId: string; variantId?: string; selectedOptionIds: string[] }): string {
  return [l.productId, l.variantId ?? "", [...l.selectedOptionIds].sort().join(",")].join("|");
}

export function addLine(lines: CartLine[], line: CartLine): CartLine[] {
  const key = lineKey(line);
  const idx = lines.findIndex((l) => lineKey(l) === key);
  if (idx >= 0) {
    return lines.map((l, i) => (i === idx ? { ...l, quantity: l.quantity + line.quantity } : l));
  }
  return [...lines, line];
}

export function removeLine(lines: CartLine[], index: number): CartLine[] {
  return lines.filter((_, i) => i !== index);
}

export function changeQty(lines: CartLine[], index: number, quantity: number): CartLine[] {
  if (quantity <= 0) return removeLine(lines, index);
  return lines.map((l, i) => (i === index ? { ...l, quantity } : l));
}

export function discountLine(lines: CartLine[], index: number, amount: number, reason: string): CartLine[] {
  return lines.map((l, i) => (i === index ? { ...l, discountAmount: amount, discountReason: reason } : l));
}

/** The ONLY total the POS may display. Delegates to the shared money math. */
export function cartTotals(pricing: CheckoutPricing, lines: CartLine[], orderDiscountAmount = 0): CartTotals {
  return computeCartTotals(pricing, lines, orderDiscountAmount);
}

// ── Promotions at the till (#225) ─────────────────────────────────────────
// The till runs the SAME evaluator the server does (`@shared/order-totals`
// → `@shared/promotions`) against the rules cached with the menu, so an
// offline sale and its later replay agree on every line.

export type TillPromotions = {
  rules: PromotionRule[];
  timeZone: string;
  couponCode: string | null;
  now: Date;
};

export type TillTotals = CartTotals & { promotions: PromotionEvaluation | null };

/**
 * The cart's totals with promotions applied. With no cached rules and no
 * coupon this is exactly `cartTotals` — a tenant without promotions sees the
 * till it always had. `discountAmount` keeps its meaning (everything taken
 * off), now including promotion amounts.
 */
export function tillTotals(
  pricing: CheckoutPricing, lines: CartLine[], orderDiscountAmount: number, promo: TillPromotions,
): TillTotals {
  if (promo.rules.length === 0) return { ...cartTotals(pricing, lines, orderDiscountAmount), promotions: null };
  const t = computeCheckoutTotals({
    pricing,
    lines: lines.map((l) => ({
      productId: l.productId, unitPrice: l.unitPrice, quantity: l.quantity, discountAmount: l.discountAmount,
      ...(l.bundled ? { bundled: true } : {}),
    })),
    rules: promo.rules,
    // Rules arrive already narrowed to this device's branch (catalog route).
    context: { now: promo.now, timeZone: promo.timeZone, channel: "pos", branchId: "", deliveryFee: 0, couponCode: promo.couponCode },
    orderDiscountAmount,
  });
  const manualLineDiscounts = lines.reduce(
    (s, l) => s + Math.min(Math.max(0, l.discountAmount ?? 0), Math.round(l.unitPrice * l.quantity * 100) / 100), 0,
  );
  const discountAmount = Math.round((manualLineDiscounts + t.orderDiscountAmount + t.promotions.discountTotal) * 100) / 100;
  const { subtotal, serviceChargeAmount, vatRate, vatAmount, vatIncludedInPrices, deliveryFee, total } = t;
  return { subtotal, serviceChargeAmount, vatRate, vatAmount, vatIncludedInPrices, deliveryFee, total, discountAmount, promotions: t.promotions };
}
