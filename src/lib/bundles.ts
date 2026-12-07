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
  effectiveUnitPrice: number;
};

/**
 * Splits one bundle line onto its components. `bundlePrice` is the price of
 * one bundle (the product's price at the branch, or the till's snapshot on a
 * replay); `manualDiscount` a POS line discount on the bundle line, taken off
 * after the bundle price and allocated over what each component has left.
 */
export function allocateBundleLine(
  parts: BundlePart[], bundleQuantity: number, bundlePrice: number, manualDiscount: number,
): BundleAllocation {
  const gross = parts.map((p) => toCents(p.unitPrice) * p.quantity * bundleQuantity);
  const grossTotal = gross.reduce((s, c) => s + c, 0);
  const effective = toCents(effectiveBundlePrice(bundlePrice, parts));
  const bundleOff = allocateCents(Math.max(0, grossTotal - effective * bundleQuantity), gross);
  const left = gross.map((g, i) => g - bundleOff[i]);
  const leftTotal = left.reduce((s, c) => s + c, 0);
  const manualOff = allocateCents(Math.min(Math.max(0, toCents(manualDiscount)), leftTotal), left);
  return {
    gross: gross.map(fromCents),
    bundleDiscount: bundleOff.map(fromCents),
    manualDiscount: manualOff.map(fromCents),
    lineTotals: left.map((c, i) => fromCents(c - manualOff[i])),
    effectiveUnitPrice: fromCents(effective),
  };
}
