import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "@/lib/i18n/client";
import { resolveCheckoutFields, type CheckoutFieldRow } from "@/lib/checkout-fields";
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
const row = (over: Partial<CheckoutFieldRow> & Pick<CheckoutFieldRow, "key">): CheckoutFieldRow => ({
  labelEn: null, labelAr: null, placeholderEn: null, placeholderAr: null, required: false, active: true, position: 10, ...over,
});
const render = (locale: "en" | "ar", fields = resolveCheckoutFields([], "EG")) =>
  renderToStaticMarkup(React.createElement(LocaleProvider, { locale }, React.createElement(CheckoutForm, { ...props, initialCart: cart, checkoutFields: fields })));

const ids = (html: string) => [...html.matchAll(/id="(co-(?:name|phone|notes|field-[a-z0-9_]+))"/g)].map((m) => m[1]);

describe("CheckoutForm renders the store's checkout fields (G4, #226)", () => {
  it("asks for name, phone and notes by default", () => {
    expect(ids(render("en"))).toEqual(["co-name", "co-phone", "co-notes"]);
  });

  it("renders a required second phone where the merchant put it, with their labels in each language", () => {
    const fields = resolveCheckoutFields([
      row({ key: "phone2", required: true, position: 3, labelEn: "Other number", labelAr: "رقم آخر" }),
      row({ key: "notes", position: 4 }),
    ], "EG");
    const en = render("en", fields);
    expect(ids(en)).toEqual(["co-name", "co-phone", "co-field-phone2", "co-notes"]);
    expect(en).toContain("Other number");
    expect(render("ar", fields)).toContain("رقم آخر");
  });

  it("hides a field the merchant switched off", () => {
    const fields = resolveCheckoutFields([row({ key: "notes", active: false })], "EG");
    expect(ids(render("en", fields))).toEqual(["co-name", "co-phone"]);
  });

  it("marks an optional field as optional, in Arabic too", () => {
    expect(render("ar")).toContain("اختياري");
  });
});
