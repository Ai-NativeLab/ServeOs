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
  it("tells the shopper, in both languages and right under the phone field, that what they enter may be kept and used to contact them", () => {
    for (const [locale, text] of [
      ["en", "Details you enter here may be kept for up to 30 days even if you don&#x27;t place the order, and the store may contact you about it."],
      ["ar", "قد نحتفظ بالبيانات التي تدخلها هنا لمدة تصل إلى 30 يومًا حتى إن لم تُرسل الطلب، وقد يتواصل معك المتجر بخصوصه."],
    ] as const) {
      const html = render(locale);
      expect(html).toContain(text);
      // Shown before anything is typed, directly after the phone input and before the next field.
      const phone = html.indexOf('id="co-phone"');
      const notice = html.indexOf('data-testid="missed-notice"');
      expect(phone).toBeGreaterThan(-1);
      expect(notice).toBeGreaterThan(phone);
      expect(html.indexOf('id="co-notes"')).toBeGreaterThan(notice);
    }
  });

  it("asks for WhatsApp consent only when the store has a connected WhatsApp number, unticked", () => {
    expect(render("en")).not.toContain("co-wa-consent");
    const html = render("en", { whatsappFollowUp: true });
    expect(html).toMatch(/<input id="co-wa-consent" type="checkbox"(?![^>]*checked)/);
    expect(render("ar", { whatsappFollowUp: true })).toContain("واتساب");
  });
});
