import { describe, it, expect } from "vitest";
import { checkoutWhatsappPayload, CHECKOUT_WHATSAPP_COPY } from "./checkout-whatsapp";

describe("checkout WhatsApp opt-in", () => {
  it("sends nothing at all when the store has no connected number — the box is not even shown", () => {
    expect(checkoutWhatsappPayload(false, true)).toEqual({});
    expect(JSON.stringify({ customerName: "A", ...checkoutWhatsappPayload(false, true) })).toBe('{"customerName":"A"}');
  });

  it("sends the opt-in only when the customer ticked the box", () => {
    expect(checkoutWhatsappPayload(true, true)).toEqual({ whatsappOptIn: true });
    expect(checkoutWhatsappPayload(true, false)).toEqual({});
  });

  it("carries its label in both languages", () => {
    expect(CHECKOUT_WHATSAPP_COPY.en.label).toMatch(/WhatsApp/);
    expect(CHECKOUT_WHATSAPP_COPY.ar.label).toMatch(/واتساب/);
    expect(CHECKOUT_WHATSAPP_COPY.en.hint).toMatch(/stop/i);
  });
});

import React from "react";
import { renderToString } from "react-dom/server";
import { CheckoutForm, type SlotOption, type OfflineMethodOption } from "./CheckoutForm";

describe("the checkout form's WhatsApp box", () => {
  const props = {
    slug: "roma", branchId: "b-1", branchName: "Main", currency: "EGP", openNow: true,
    pricing: { vatEnabled: true, vatRate: 14, pricesIncludeVat: true, serviceChargeRate: 0 },
    slots: [] as SlotOption[], methods: [] as OfflineMethodOption[],
    initialCart: {
      branchId: "b-1",
      lines: [{ productId: "p", nameEn: "Margherita", nameAr: "مارغريتا", quantity: 1, unitPrice: 100, selectedOptionIds: [], modifierSummaryEn: "" }],
    },
  };

  it("is offered, in both languages and UNCHECKED, when the store sends WhatsApp updates", () => {
    const html = renderToString(React.createElement(CheckoutForm, { ...props, whatsappUpdates: true }));
    expect(html).toContain("Send me updates about this order on WhatsApp");
    expect(html).toContain("واتساب");
    const box = html.match(/<input[^>]*id="co-whatsapp"[^>]*>/)?.[0] ?? "";
    expect(box).toContain('type="checkbox"');
    expect(box).not.toMatch(/\schecked/);
  });

  it("is absent for a store with no connected number", () => {
    const html = renderToString(React.createElement(CheckoutForm, props));
    expect(html).not.toContain("co-whatsapp");
    expect(html).not.toContain("WhatsApp");
  });
});
