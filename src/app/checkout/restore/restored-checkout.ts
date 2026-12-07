import type { Cart } from "../../_components/cart";
import type { MissedOrder } from "@/server/missed-orders";

/** What the checkout page needs to reopen a missed order's cart (spec §5). */
export type RestoredCheckout = { token: string; cart: Cart; name: string; phone: string; address: string };

/**
 * The checkout, prefilled on the SERVER from a cart link (review fix): the
 * cart and the shopper's details travel in the rendered page, never through
 * the browser's storage — the link may be opened on someone else's device.
 */
export function restoredCheckout(missed: MissedOrder, token: string): RestoredCheckout {
  return {
    token,
    cart: {
      branchId: missed.branchId,
      lines: missed.cart.map((l) => ({
        productId: l.productId, ...(l.variantId ? { variantId: l.variantId } : {}), nameEn: l.nameEn, nameAr: l.nameAr,
        quantity: l.quantity, unitPrice: l.unitPrice, selectedOptionIds: l.selectedOptionIds, modifierSummaryEn: "",
        ...(l.dimensions ? { dimensions: l.dimensions } : {}),
      })),
    },
    name: missed.customerName ?? "",
    phone: missed.phone ?? "",
    address: missed.formValues.addressText ?? "",
  };
}

/**
 * What the checkout may do with this browser's storage. Opened from a cart
 * link it does none of it: it neither reads nor overwrites the device's own
 * saved cart and details, and does not remember the restored shopper's.
 */
export function checkoutStoragePolicy(fromCartLink: boolean) {
  const own = !fromCartLink;
  return { loadDeviceCart: own, readSavedDetails: own, saveDetailsAfterOrder: own, clearDeviceCartAfterOrder: own };
}
