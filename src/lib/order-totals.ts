// The ONLY place order money math lives. Server (placeOrder) computes and
// persists these numbers; checkout renders the same breakdown client-side.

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

/** Percentages are honoured to four decimal places (14, 15, 12.5, 2.75, …). */
const RATE_SCALE = 10_000;

/**
 * `amount × numerator / denominator`, rounded HALF-UP TO THE CENT ON DECIMALS.
 *
 * This is the one place a rate meets an amount, and it is done in integers
 * because `round2(amount * (rate / 100))` is not decimal rounding: 1.50 × 15% is
 * exactly 0.225, a double holds it as 0.22499999999999998, and `Math.round`
 * then gives 0.22. Tax authorities round the DECIMAL value half-up (ZATCA XML
 * Implementation Standard §10: "half-way values always round up"), so the VAT
 * on that line is 0.23.
 *
 * The amount is taken in whole cents and the two percentages in ten-thousandths,
 * so the quotient is exact; `BigInt` keeps it exact for any amount. It differs
 * from the old arithmetic ONLY on exact half-cent ties, and only upward by one
 * cent — `order-totals.test.ts` proves that against the previous implementation
 * over every amount from 0.00 to 3,000.00 at each rate.
 *
 * `BigInt(…)` calls rather than `1n` literals: this file is compiled for the
 * web app's ES2017 target as well as the POS.
 */
function proportion(amount: number, numerator: number, denominator: number): number {
  const cents = BigInt(Math.round(Math.abs(amount) * 100));
  const top = cents * BigInt(Math.round(numerator * RATE_SCALE));
  const bottom = BigInt(Math.round(denominator * RATE_SCALE));
  if (bottom === BigInt(0)) return 0;
  const two = BigInt(2);
  const rounded = Number((two * top + bottom) / (two * bottom)) / 100;
  return amount < 0 ? -rounded : rounded;
}

type Proportion = (amount: number, numerator: number, denominator: number) => number;

function orderTotals(
  pricing: CheckoutPricing, subtotal: number, deliveryFee: number, proportion: Proportion,
): OrderTotals {
  const sub = round2(subtotal);
  const fee = round2(deliveryFee);
  const serviceChargeAmount = proportion(sub, pricing.serviceChargeRate, 100);
  const taxable = round2(sub + serviceChargeAmount);

  if (!pricing.vatEnabled) {
    return { subtotal: sub, serviceChargeAmount, vatRate: 0, vatAmount: 0, vatIncludedInPrices: false, deliveryFee: fee, total: round2(taxable + fee) };
  }
  if (pricing.pricesIncludeVat) {
    const vatAmount = proportion(taxable, pricing.vatRate, 100 + pricing.vatRate);
    return { subtotal: sub, serviceChargeAmount, vatRate: pricing.vatRate, vatAmount, vatIncludedInPrices: true, deliveryFee: fee, total: round2(taxable + fee) };
  }
  const vatAmount = proportion(taxable, pricing.vatRate, 100);
  return { subtotal: sub, serviceChargeAmount, vatRate: pricing.vatRate, vatAmount, vatIncludedInPrices: false, deliveryFee: fee, total: round2(taxable + vatAmount + fee) };
}

export function computeOrderTotals(pricing: CheckoutPricing, subtotal: number, deliveryFee: number): OrderTotals {
  return orderTotals(pricing, subtotal, deliveryFee, proportion);
}

/**
 * The totals a till built BEFORE the half-up fix computes — the previous
 * arithmetic, `round2(amount * (rate / 100))` on binary floats, kept verbatim.
 *
 * NOT FOR PRICING ANYTHING NEW. It exists for one caller: replaying an offline
 * sale from such a till (`placeOrder`'s replay path). That till rang this total
 * and the customer paid it, so when the server's own total is one cent higher
 * the server needs to be able to RECOGNISE the till's figure as the old
 * rounding of the same sale rather than as a price disagreement. It differs
 * from `computeOrderTotals` only on exact half-cent ties, by one cent.
 */
export function computeOrderTotalsAsOlderTills(pricing: CheckoutPricing, subtotal: number, deliveryFee: number): OrderTotals {
  return orderTotals(pricing, subtotal, deliveryFee, (amount, numerator, denominator) => round2(amount * (numerator / denominator)));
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
