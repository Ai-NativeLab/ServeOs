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
