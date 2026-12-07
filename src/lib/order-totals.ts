// The ONLY place order money math lives. Server (placeOrder) computes and
// persists these numbers; checkout renders the same breakdown client-side.
import { evaluatePromotions, type PromotionContext, type PromotionEvaluation } from "./promotions";
import type { PromotionRule } from "./promotion-rules";

export type CheckoutPricing = {
  vatEnabled: boolean;
  vatRate: number;           // percent, e.g. 14
  pricesIncludeVat: boolean; // true: VAT shown as informational, already in prices
  serviceChargeRate: number; // percent; 0 = off (capability-gated upstream)
};

export type OrderTotals = {
  subtotal: number;
  serviceChargeAmount: number;
  vatRate: number;
  vatAmount: number;
  vatIncludedInPrices: boolean;
  deliveryFee: number;
  total: number;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

export function computeOrderTotals(pricing: CheckoutPricing, subtotal: number, deliveryFee: number): OrderTotals {
  const sub = round2(subtotal);
  const fee = round2(deliveryFee);
  const serviceChargeAmount = round2(sub * (pricing.serviceChargeRate / 100));
  const taxable = round2(sub + serviceChargeAmount);

  if (!pricing.vatEnabled) {
    return { subtotal: sub, serviceChargeAmount, vatRate: 0, vatAmount: 0, vatIncludedInPrices: false, deliveryFee: fee, total: round2(taxable + fee) };
  }
  if (pricing.pricesIncludeVat) {
    const vatAmount = round2(taxable * (pricing.vatRate / (100 + pricing.vatRate)));
    return { subtotal: sub, serviceChargeAmount, vatRate: pricing.vatRate, vatAmount, vatIncludedInPrices: true, deliveryFee: fee, total: round2(taxable + fee) };
  }
  const vatAmount = round2(taxable * (pricing.vatRate / 100));
  return { subtotal: sub, serviceChargeAmount, vatRate: pricing.vatRate, vatAmount, vatIncludedInPrices: false, deliveryFee: fee, total: round2(taxable + vatAmount + fee) };
}

export type LineForTotals = { unitPrice: number; quantity: number; discountAmount?: number };
export type CartTotals = OrderTotals & { discountAmount: number };

/** A line's money after its own discount. Never negative. */
export function computeLineTotal(line: LineForTotals): number {
  const gross = round2(line.unitPrice * line.quantity);
  return Math.max(0, round2(gross - round2(line.discountAmount ?? 0)));
}

/**
 * The whole cart. Discounts reduce the taxable base, so they are applied
 * BEFORE the service charge and VAT — computeOrderTotals is called exactly
 * once, with the already-discounted subtotal. POS delivery fee is always 0.
 */
export function computeCartTotals(
  pricing: CheckoutPricing,
  lines: LineForTotals[],
  orderDiscountAmount = 0,
): CartTotals {
  const gross = round2(lines.reduce((s, l) => s + computeLineTotal(l), 0));
  const orderDiscount = Math.min(round2(orderDiscountAmount), gross);
  const discounted = round2(gross - orderDiscount);

  const lineDiscounts = round2(
    lines.reduce((s, l) => s + Math.min(round2(l.discountAmount ?? 0), round2(l.unitPrice * l.quantity)), 0),
  );

  return {
    ...computeOrderTotals(pricing, discounted, 0),
    discountAmount: round2(lineDiscounts + orderDiscount),
  };
}

// ── Promotions (G3, #225) ──────────────────────────────────────────────────
// Spec: docs/moai/specs/2026-12-07-coupons-promotions-design.md. The storefront,
// the WhatsApp runner, the till and placeOrder all finish an order's money
// through `totalsAfterPromotions`, so their totals agree by construction.

/**
 * The order-level discount slot: the manual order discount plus the trade
 * account's percentage of `subtotal`, never more than the subtotal. This is
 * placeOrder's former inline arithmetic, moved here unchanged so the client
 * computes the same figure.
 */
export function computeOrderLevelDiscount(
  subtotal: number, orderDiscountAmount = 0, tradeDiscountPercent: number | null = null,
): { tradeDiscountAmount: number; orderDiscount: number } {
  const tradeDiscountAmount = tradeDiscountPercent
    ? Math.round(subtotal * (tradeDiscountPercent / 100) * 100) / 100
    : 0;
  const orderDiscount = Math.min(Math.max(0, orderDiscountAmount + tradeDiscountAmount), subtotal);
  return { tradeDiscountAmount, orderDiscount };
}

export type CheckoutTotals = OrderTotals & {
  /** Σ line totals before promotions (after manual line discounts). */
  merchandiseSubtotal: number;
  /** Each line's total after its promotions — what the order stores. */
  lineTotals: number[];
  /** The order-level slot (manual order discount + trade). */
  orderDiscountAmount: number;
  tradeDiscountAmount: number;
  promotions: PromotionEvaluation;
};

/**
 * Finishes an order's money once promotions are known: each line loses its
 * promotion amounts, the order-level slot comes off the post-promotion
 * subtotal (spec §3 step 7), and computeOrderTotals runs exactly once — so
 * VAT and the service charge are computed on the discounted base (§6). The
 * delivery fee is the fee before promotions; free delivery comes off it here.
 */
export function totalsAfterPromotions(
  pricing: CheckoutPricing,
  lineTotalsBefore: number[],
  promotions: PromotionEvaluation,
  deliveryFee: number,
  orderDiscountAmount = 0,
  tradeDiscountPercent: number | null = null,
): CheckoutTotals {
  // Accumulated exactly as placeOrder always has, so an order with no
  // promotion produces the same figures to the last float bit.
  let subtotal = lineTotalsBefore.reduce((s, t) => s + t, 0);
  const lineTotals = lineTotalsBefore.map((t, i) => {
    const off = promotions.lineDiscounts[i] ?? 0;
    return off > 0 ? (Math.round(t * 100) - Math.round(off * 100)) / 100 : t;
  });
  const promoOnLines = promotions.lineDiscounts.reduce((s, d) => s + Math.round(d * 100), 0);
  if (promoOnLines > 0) subtotal = (Math.round(subtotal * 100) - promoOnLines) / 100;
  const { tradeDiscountAmount, orderDiscount } = computeOrderLevelDiscount(subtotal, orderDiscountAmount, tradeDiscountPercent);
  const chargedDelivery = promotions.deliveryDiscount > 0
    ? (Math.round(deliveryFee * 100) - Math.round(promotions.deliveryDiscount * 100)) / 100
    : deliveryFee;
  return {
    ...computeOrderTotals(pricing, subtotal - orderDiscount, chargedDelivery),
    merchandiseSubtotal: promotions.merchandiseSubtotal,
    lineTotals,
    orderDiscountAmount: orderDiscount,
    tradeDiscountAmount,
    promotions,
  };
}

export type CheckoutLine = {
  productId: string; unitPrice: number; quantity: number; discountAmount?: number;
  /** A bundle line (conversion spec §1): only whole-cart rules reach it. */
  bundled?: boolean;
};

/**
 * The whole checkout, client side: line totals (after manual line
 * discounts), promotions, then the order-level slot and tax. placeOrder runs
 * the same two steps on the lines it resolves from the live catalog.
 */
export function computeCheckoutTotals(input: {
  pricing: CheckoutPricing;
  lines: CheckoutLine[];
  rules: PromotionRule[];
  context: PromotionContext;
  orderDiscountAmount?: number;
  tradeDiscountPercent?: number | null;
}): CheckoutTotals {
  const before = input.lines.map((l) => computeLineTotal({
    unitPrice: l.unitPrice, quantity: l.quantity,
    discountAmount: Math.min(Math.max(0, l.discountAmount ?? 0), Math.round(l.unitPrice * l.quantity * 100) / 100),
  }));
  const promotions = evaluatePromotions(
    input.rules,
    input.lines.map((l, i) => ({
      productId: l.productId, unitPrice: l.unitPrice, quantity: l.quantity, lineTotal: before[i],
      ...(l.bundled ? { bundled: true } : {}),
    })),
    input.context,
  );
  return totalsAfterPromotions(
    input.pricing, before, promotions, input.context.deliveryFee, input.orderDiscountAmount ?? 0, input.tradeDiscountPercent ?? null,
  );
}
