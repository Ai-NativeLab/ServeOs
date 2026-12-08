import { describe, expect, it } from "vitest";
import { checkoutEmailOffered, checkoutEmailLabel } from "./checkout-messaging";

describe("the checkout email field (#229)", () => {
  it("is offered for ETA filing (unchanged) or when the store sends order emails or offers", () => {
    expect(checkoutEmailOffered({ fiscalEnabled: false, orderEmails: false, marketing: false })).toBe(false);
    expect(checkoutEmailOffered({ fiscalEnabled: true, orderEmails: false, marketing: false })).toBe(true);
    expect(checkoutEmailOffered({ fiscalEnabled: false, orderEmails: true, marketing: false })).toBe(true);
    expect(checkoutEmailOffered({ fiscalEnabled: false, orderEmails: false, marketing: true })).toBe(true);
  });

  it("keeps the tax-receipt label for a store that only files with ETA", () => {
    expect(checkoutEmailLabel({ fiscalEnabled: true, orderEmails: false }).en).toBe("Email (optional) — for your tax receipt");
  });

  it("says what the address is for, in English and Arabic, and never mentions offers", () => {
    const l = checkoutEmailLabel({ fiscalEnabled: false, orderEmails: true });
    expect(l.en).toMatch(/order updates/);
    expect(l.ar).toMatch(/طلب/);
    expect(`${l.en} ${l.ar}`).not.toMatch(/offer|عروض/i);
  });
});
