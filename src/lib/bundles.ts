/**
 * Bundle money (conversion spec §3). Pure and client-safe: the storefront,
 * the till and `placeOrder` price a bundle with these two functions, in
 * integer piastres, so they agree by construction.
 *
 * A bundle is sold as one cart line and recorded as its components. Its
 * discount — Σ component gross − bundle price × quantity — is a PRICE, fixed
 * before any promotion: it is allocated to the component lines by largest
 * remainder weighted by each component's gross (ties: lower index), and is
 * part of each component's `discount_amount`.
 */
import { allocateCents } from "./promotions";

export type BundlePart = { unitPrice: number; quantity: number };

const toCents = (n: number) => Math.round(n * 100);
const fromCents = (c: number) => c / 100;

/** One bundle's price as charged: the bundle price, never more than its parts. */
export function effectiveBundlePrice(bundlePrice: number, parts: BundlePart[]): number {
  const partsCents = parts.reduce((s, p) => s + toCents(p.unitPrice) * p.quantity, 0);
  return fromCents(Math.min(toCents(bundlePrice), partsCents));
}

export type BundleAllocation = {
  /** Per component: unit price × component quantity × bundle quantity. */
  gross: number[];
  /** Per component: its share of the bundle discount. */
  bundleDiscount: number[];
  /** Per component: its share of a manual line discount on the bundle line. */
  manualDiscount: number[];
  /** Per component: gross − both discounts. Σ = what the bundle line costs. */
  lineTotals: number[];
  /** Per component: the unit price recorded (its live price, unless a till
   *  price above the parts had to be carried — see `tillWins`). */
  unitPrices: number[];
  effectiveUnitPrice: number;
};

/**
 * Splits one bundle line onto its components. `bundlePrice` is the price of
 * one bundle (the product's price at the branch, or the till's snapshot on a
 * replay); `manualDiscount` a POS line discount on the bundle line, taken off
 * after the bundle price and allocated over what each component has left.
 *
 * `tillWins` (replay of a till sale whose price drifted): the till's price is
 * what the drawer holds, so it is booked as it is — never capped at the
 * parts. When it is above what the parts cost now, each component's unit
 * price is raised to carry its share (shares by gross, rounded up to a whole
 * piastre per unit; the rounding comes back as a small bundle discount), so
 * every component still reads unit × quantity − discount = net.
 */
export function allocateBundleLine(
  parts: BundlePart[], bundleQuantity: number, bundlePrice: number, manualDiscount: number,
  opts: { tillWins?: boolean } = {},
): BundleAllocation {
  let units = parts.map((p) => toCents(p.unitPrice));
  const partsPerBundle = units.reduce((s, u, k) => s + u * parts[k].quantity, 0);
  const effective = opts.tillWins ? toCents(bundlePrice) : toCents(effectiveBundlePrice(bundlePrice, parts));
  let bundleOff: number[];
  if (effective > partsPerBundle) {
    // Only reachable when the till wins: carry the till's price on the parts.
    const weights = partsPerBundle > 0 ? units.map((u, k) => u * parts[k].quantity) : parts.map((p) => p.quantity);
    const share = allocateCents(effective, weights);
    units = share.map((s, k) => Math.ceil(s / parts[k].quantity));
    bundleOff = share.map((s, k) => (units[k] * parts[k].quantity - s) * bundleQuantity);
  } else {
    const gross = units.map((u, k) => u * parts[k].quantity * bundleQuantity);
    bundleOff = allocateCents(Math.max(0, partsPerBundle * bundleQuantity - effective * bundleQuantity), gross);
  }
  const gross = units.map((u, k) => u * parts[k].quantity * bundleQuantity);
  const left = gross.map((g, i) => g - bundleOff[i]);
  const leftTotal = left.reduce((s, c) => s + c, 0);
  const manualOff = allocateCents(Math.min(Math.max(0, toCents(manualDiscount)), leftTotal), left);
  return {
    gross: gross.map(fromCents),
    bundleDiscount: bundleOff.map(fromCents),
    manualDiscount: manualOff.map(fromCents),
    lineTotals: left.map((c, i) => fromCents(c - manualOff[i])),
    unitPrices: units.map(fromCents),
    effectiveUnitPrice: fromCents(effective),
  };
}
