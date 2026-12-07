import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";

// The form imports its server actions; this render never calls them.
vi.mock("./loyalty-actions", () => ({ checkoutLoyaltyAction: vi.fn() }));
vi.mock("./coupon-actions", () => ({ checkCouponAction: vi.fn(), checkoutOffersAction: vi.fn() }));

import { CheckoutForm } from "./CheckoutForm";
import type { Cart } from "@/app/_components/cart";
import { DEFAULT_LOYALTY_RULES } from "@/lib/loyalty";

const props = {
  slug: "roma", branchId: "00000000-0000-4000-8000-000000000001", branchName: "Main",
  pricing: { vatEnabled: false, vatRate: 0, pricesIncludeVat: false, serviceChargeRate: 0 },
  currency: "EGP", openNow: true, slots: [], methods: [], initialName: "Mona", initialPhone: "01012345678",
  timeZone: "Africa/Cairo",
};
const cart: Cart = {
  branchId: props.branchId,
  lines: [{ productId: "pizza", nameEn: "Margherita", nameAr: "مارجريتا", quantity: 2, unitPrice: 100, selectedOptionIds: [], modifierSummaryEn: "" }],
};
const rules = { ...DEFAULT_LOYALTY_RULES, creditEnabled: true, pointsEnabled: true };

describe("CheckoutForm — store credit and points (G13)", () => {
  it("offers 'use my credit' and 'use my points' with the balances", () => {
    const html = renderToString(React.createElement(CheckoutForm, {
      ...props, initialCart: cart, loyalty: { rules, creditMinor: 2500, points: 400 },
    }));
    expect(html).toContain("loyalty-panel");
    expect(html).toContain("Use my store credit");
    expect(html).toContain("25.00");
    expect(html).toContain("Use my points");
    expect(html).toContain("400");
  });

  it("explains the minimum when the points balance is below it", () => {
    const html = renderToString(React.createElement(CheckoutForm, {
      ...props, initialCart: cart, loyalty: { rules, creditMinor: 0, points: 40 },
    }));
    expect(html).toContain("You need at least 100 points");
  });

  it("shows nothing for a shopper with no balance or no programme — the old checkout", () => {
    const none = renderToString(React.createElement(CheckoutForm, { ...props, initialCart: cart }));
    expect(none).not.toContain("loyalty-panel");
    const empty = renderToString(React.createElement(CheckoutForm, { ...props, initialCart: cart, loyalty: { rules, creditMinor: 0, points: 0 } }));
    expect(empty).not.toContain("loyalty-panel");
  });
});
