import { describe, expect, it } from "vitest";
import { checkoutMarketingCopy, checkoutMarketingPayload } from "./checkout-marketing";

describe("the checkout offers box (#229)", () => {
  it("names the store and only the channels it can use, in English and Arabic", () => {
    const both = checkoutMarketingCopy({ storeName: "Roma", whatsapp: true });
    expect(both.en).toBe("Send me offers from Roma by WhatsApp or email");
    expect(both.ar).toContain("Roma");
    expect(both.ar).toContain("واتساب");
    const email = checkoutMarketingCopy({ storeName: "Roma", whatsapp: false });
    expect(email.en).toBe("Send me offers from Roma by email");
    expect(`${email.en}${email.ar}${email.hintEn}${email.hintAr}`).not.toMatch(/WhatsApp|واتساب/);
  });

  it("tells the customer how to stop before they agree", () => {
    expect(checkoutMarketingCopy({ storeName: "R", whatsapp: true }).hintEn).toMatch(/STOP.*unsubscribe/);
  });

  it("sends consent only as a literal true, and only when the box was offered and ticked", () => {
    expect(checkoutMarketingPayload(true, true)).toEqual({ marketingOptIn: true });
    expect(checkoutMarketingPayload(true, false)).toEqual({});
    expect(checkoutMarketingPayload(false, true)).toEqual({});
  });
});
