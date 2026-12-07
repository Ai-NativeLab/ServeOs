import { computeShippingFee } from "@/lib/order-totals";
import type { VerticalCapabilities } from "@/server/verticals/types";

export type CheckoutFulfilment = "delivery" | "pickup" | "shipping";

/** A shipping zone as the checkout needs it — plain numbers, safe to hand a client component. */
export type ShippingZoneOption = {
  id: string;
  nameEn: string;
  nameAr: string;
  areas: string[];
  fee: number;
  freeShippingThreshold: number | null;
  etaMinDays: number;
  etaMaxDays: number;
};

/**
 * What the checkout offers, by capability (S1), in display order; the first is
 * the default. A business with premises keeps delivery and pickup exactly as
 * before and gains shipping once it has an active zone. A business without
 * premises only ships — so with no zone yet it offers nothing at all.
 */
export function checkoutFulfilmentOptions(
  caps: Pick<VerticalCapabilities, "premises" | "shipping">,
  activeZoneCount: number,
): CheckoutFulfilment[] {
  const ships = caps.shipping && activeZoneCount > 0;
  if (!caps.premises) return ships ? ["shipping"] : [];
  return ships ? ["delivery", "pickup", "shipping"] : ["delivery", "pickup"];
}

/** The fee the checkout shows for a zone — computeShippingFee, the server's own rule. */
export function shippingQuote(zone: ShippingZoneOption | undefined, merchandiseSubtotal: number): { fee: number; free: boolean } {
  if (!zone) return { fee: 0, free: false };
  const fee = computeShippingFee(zone, merchandiseSubtotal);
  return { fee, free: fee === 0 };
}
