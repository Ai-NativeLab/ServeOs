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

describe("CheckoutForm's tax-receipt email on a fiscal store (spec §2)", () => {
  const renderFiscal = (fields: ReturnType<typeof resolveCheckoutFields>) => renderToStaticMarkup(React.createElement(
    LocaleProvider, { locale: "en" }, React.createElement(CheckoutForm, { ...props, initialCart: cart, checkoutFields: fields, fiscalEnabled: true }),
  ));

  it("keeps its own receipt input when the store's email field is only relabelled, not designated", () => {
    const html = renderFiscal(resolveCheckoutFields([row({ key: "email", labelEn: "Gift recipient's email", labelAr: "بريد المستلم" })], "EG"));
    expect(html).toContain('id="co-field-email"');
    expect(html).toContain('id="co-email"');
  });

  it("asks once when the merchant designated the email field as the receipt email", () => {
    const html = renderFiscal(resolveCheckoutFields([row({ key: "email", receiptEmail: true })], "EG"));
    expect(html).toContain('id="co-field-email"');
    expect(html).not.toContain('id="co-email"');
  });
});

describe("CheckoutForm asks for the governorate, then the area (G4, #226)", () => {
  const gov = { id: "g-c", nameEn: "Cairo", nameAr: "القاهرة", sortOrder: 0 };
  const areas = [
    { id: "a-1", nameEn: "Maadi", nameAr: "المعادي", deliveryFee: "30", minOrderAmount: "0", etaMinutes: 40, governorate: gov },
    { id: "a-2", nameEn: "Old zone", nameAr: "منطقة قديمة", deliveryFee: "15", minOrderAmount: "0", etaMinutes: null, governorate: null },
  ];
  const renderAreas = (locale: "en" | "ar", initialAreas: typeof areas) => renderToStaticMarkup(React.createElement(
    LocaleProvider, { locale }, React.createElement(CheckoutForm, { ...props, initialCart: cart, initialAreas }),
  ));

  it("offers the governorates (and Other areas) first, in the shopper's language", () => {
    const en = renderAreas("en", areas);
    expect(en).toContain('id="co-governorate"');
    expect(en).toMatch(/<option value="g-c">Cairo<\/option>/);
    expect(en).toContain("Other areas");
    expect(renderAreas("ar", areas)).toMatch(/<option value="g-c">القاهرة<\/option>/);
  });

  it("keeps the single area list for a store whose areas have no governorate", () => {
    const html = renderAreas("en", [areas[1]]);
    expect(html).not.toContain('id="co-governorate"');
    expect(html).toContain("Old zone");
  });
});
