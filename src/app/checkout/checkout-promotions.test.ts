import { describe, it, expect } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";
import { CheckoutForm } from "./CheckoutForm";
import type { Cart } from "@/app/_components/cart";
import type { PromotionRule } from "@/lib/promotion-rules";

const props = {
  slug: "roma", branchId: "00000000-0000-4000-8000-000000000001", branchName: "Main",
  pricing: { vatEnabled: false, vatRate: 0, pricesIncludeVat: false, serviceChargeRate: 0 },
  currency: "EGP", openNow: true, slots: [], methods: [], initialName: "Mona", initialPhone: "01012345678",
  timeZone: "Africa/Cairo",
};
const cart: Cart = {
  branchId: props.branchId,
  lines: [
    { productId: "pizza", nameEn: "Margherita", nameAr: "مارجريتا", quantity: 2, unitPrice: 100, selectedOptionIds: [], modifierSummaryEn: "" },
    { productId: "cola", nameEn: "Cola", nameAr: "كولا", quantity: 1, unitPrice: 20, selectedOptionIds: [], modifierSummaryEn: "" },
  ],
};
const offer: PromotionRule = {
  id: "11111111-1111-4111-8111-111111111111", nameEn: "Pizza Monday", nameAr: "اثنين البيتزا", code: null,
  type: "percentage", value: "10", buyQuantity: null, getQuantity: null, productIds: ["pizza"], getProductIds: null,
  branchIds: null, channels: ["web"], minSubtotal: null, startsAt: null, endsAt: null, schedule: null,
  status: "active", usageLimit: null, usageCount: 0, perCustomerLimit: null,
};

describe("CheckoutForm — promotions (#225)", () => {
  it("shows an automatic offer on its line and in the totals", () => {
    const html = renderToString(React.createElement(CheckoutForm, { ...props, initialCart: cart, promotionRules: [offer] }));
    expect(html).toContain("Pizza Monday");
    expect(html).toContain("line-discount");
    // 220.00 before, 20.00 off the pizzas, 200.00 to pay.
    expect(html).toContain("220.00");
    expect(html).toContain("200.00");
  });

  it("offers a promo code field", () => {
    const html = renderToString(React.createElement(CheckoutForm, { ...props, initialCart: cart }));
    expect(html).toContain("co-coupon");
    expect(html).toContain("Promo code");
  });

  it("with no offers, shows exactly the old totals", () => {
    const html = renderToString(React.createElement(CheckoutForm, { ...props, initialCart: cart }));
    expect(html).not.toContain("line-discount");
    expect(html).toContain("220.00");
  });
});
