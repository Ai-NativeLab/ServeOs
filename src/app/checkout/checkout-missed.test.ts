import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "@/lib/i18n/client";
import type { Cart } from "@/app/_components/cart";
import { CheckoutForm } from "./CheckoutForm";

const props = {
  slug: "roma", branchId: "00000000-0000-4000-8000-000000000001", branchName: "Main",
  pricing: { vatEnabled: false, vatRate: 0, pricesIncludeVat: false, serviceChargeRate: 0 },
  currency: "EGP", openNow: true, slots: [], methods: [], timeZone: "Africa/Cairo",
};
const cart: Cart = {
  branchId: props.branchId,
  lines: [{ productId: "pizza", nameEn: "Margherita", nameAr: "مارجريتا", quantity: 1, unitPrice: 100, selectedOptionIds: [], modifierSummaryEn: "" }],
};
const render = (locale: "en" | "ar", extra: Record<string, unknown> = {}) => renderToStaticMarkup(
  React.createElement(LocaleProvider, { locale }, React.createElement(CheckoutForm, { ...props, initialCart: cart, ...extra })),
);

describe("CheckoutForm and missed orders (G5, #228)", () => {
  it("tells the shopper, in both languages, that what they enter may be used to help complete the order", () => {
    expect(render("en")).toContain("The details you enter may be used to help you complete this order.");
    expect(render("ar")).toContain("قد تُستخدم البيانات التي تدخلها لمساعدتك على إتمام هذا الطلب.");
  });

  it("asks for WhatsApp consent only when the store has a connected WhatsApp number, unticked", () => {
    expect(render("en")).not.toContain("co-wa-consent");
    const html = render("en", { whatsappFollowUp: true });
    expect(html).toMatch(/<input id="co-wa-consent" type="checkbox"(?![^>]*checked)/);
    expect(render("ar", { whatsappFollowUp: true })).toContain("واتساب");
  });
});
