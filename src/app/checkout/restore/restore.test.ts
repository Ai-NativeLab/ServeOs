import { describe, it, expect } from "vitest";
import { en } from "@/lib/i18n/en";
import { ar } from "@/lib/i18n/ar";
import type { MissedOrder } from "@/server/missed-orders";
import { restoredCheckout, checkoutStoragePolicy } from "./restored-checkout";

const missed = {
  id: "m-1", branchId: "b-1", customerName: "Mona", phone: "+201012345678",
  cart: [{ productId: "p-1", quantity: 2, selectedOptionIds: [], nameEn: "Pie", nameAr: "فطيرة", unitPrice: 50 }],
  formValues: { fulfillmentType: "delivery", addressText: "9 St", paymentMethod: "cash" },
} as unknown as MissedOrder;

describe("the cart link (G5, #228; review fix)", () => {
  it("prefills the checkout from the server-rendered page: the cart and the shopper's details", () => {
    expect(restoredCheckout(missed, "tok")).toEqual({
      token: "tok",
      cart: { branchId: "b-1", lines: [{ productId: "p-1", nameEn: "Pie", nameAr: "فطيرة", quantity: 2, unitPrice: 50, selectedOptionIds: [], modifierSummaryEn: "" }] },
      name: "Mona", phone: "+201012345678", address: "9 St",
    });
  });

  it("writes nothing to that browser's storage and leaves its own saved cart and details alone", () => {
    expect(checkoutStoragePolicy(true)).toEqual({
      loadDeviceCart: false, readSavedDetails: false, saveDetailsAfterOrder: false, clearDeviceCartAfterOrder: false,
    });
    expect(checkoutStoragePolicy(false)).toEqual({
      loadDeviceCart: true, readSavedDetails: true, saveDetailsAfterOrder: true, clearDeviceCartAfterOrder: true,
    });
  });

  it("explains an expired link in the shopper's language", () => {
    expect(en["restore.expiredTitle"]).toBe("This link has expired");
    expect(ar["restore.expiredTitle"]).toMatch(/[؀-ۿ]/);
  });
});
