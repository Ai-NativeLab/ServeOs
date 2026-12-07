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

export type PriceChange =
  | { mode: "set"; value: number }
  | { mode: "percent"; value: number }
  | { mode: "amount"; value: number };

/**
 * G9 bulk edit: a product's new REGULAR price after one change. Worked in
 * integer minor units and rounded half away from zero to 2 decimals, so
 * 19.99 + 10% is 21.99 (21.989) and 10.50 + 5% is 11.03 (11.025). Returns the
 * raw result — a caller decides whether it is sellable (bulk edit refuses
 * anything under 0.01). Throws on a non-finite input.
 */
export function applyPriceChange(current: string | number, change: PriceChange): number {
  const base = Number(current);
  if (!Number.isFinite(base) || !Number.isFinite(change.value)) throw new Error("applyPriceChange: non-finite input");
  const toCents = (n: number) => {
    // toFixed(6) first drops binary noise (0.1 * 100 = 10.000000000000002) so
    // a value that is exactly on a half rounds the way a person expects.
    const x = Number(n.toFixed(6));
    return Math.sign(x) * Math.round(Math.abs(x));
  };
  const cents = toCents(base * 100);
  let next: number;
  if (change.mode === "set") next = toCents(change.value * 100);
  else if (change.mode === "percent") next = toCents((cents * (100 + change.value)) / 100);
  else next = cents + toCents(change.value * 100);
  return next / 100;
}
