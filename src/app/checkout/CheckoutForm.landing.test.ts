import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CheckoutForm } from "./CheckoutForm";

const base = {
  slug: "mugs", branchId: "b1", branchName: "Main", currency: "EGP", openNow: true, slots: [], methods: [],
  pricing: { vatRate: 0, vatEnabled: false, pricesIncludeVat: false, serviceChargeRate: 0 } as never,
};
const line = { productId: "p1", nameEn: "Clay mug", nameAr: "كوب", quantity: 2, unitPrice: 150, selectedOptionIds: [], modifierSummaryEn: "" };

describe("CheckoutForm on a landing page (#239)", () => {
  it("checks out the caller's own cart (the landing page's product), not the browser cart", () => {
    const html = renderToStaticMarkup(React.createElement(CheckoutForm, {
      ...base, fixedCart: { branchId: "b1", lines: [line] }, landingPageId: "7a1c2e0a-3b4d-4c5e-8f90-123456789abc", onPlaced: () => {},
    }));
    expect(html).toContain("Clay mug");
    expect(html).not.toContain("Your cart is empty");
  });

  it("the landing page's own button label replaces \"Place order\", keeping the total", () => {
    const html = renderToStaticMarkup(React.createElement(CheckoutForm, {
      ...base, fixedCart: { branchId: "b1", lines: [line] }, onPlaced: () => {}, submitLabel: "Get yours",
    }));
    expect(html).toMatch(/>Get yours — EGP\s300\.00</);
    expect(html).not.toContain("Place order");
  });

  it("without those props it is the storefront checkout, unchanged (starts from the browser cart)", () => {
    const html = renderToStaticMarkup(React.createElement(CheckoutForm, base));
    expect(html).not.toContain("Clay mug");
  });
});
