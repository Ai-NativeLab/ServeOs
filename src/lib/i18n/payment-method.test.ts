import { describe, it, expect } from "vitest";
import { createI18n } from "./index";
import { paymentMethodLabel } from "./payment-method";

describe("paymentMethodLabel", () => {
  const en = createI18n("en");
  const ar = createI18n("ar");

  it("translates a method the merchant left at its default name", () => {
    expect(paymentMethodLabel(ar, { type: "vodafone_cash", label: "Vodafone Cash" })).toBe("فودافون كاش");
    expect(paymentMethodLabel(ar, { type: "instapay", label: "InstaPay" })).toBe("إنستاباي");
    expect(paymentMethodLabel(ar, { type: "mobile_wallet", label: "Mobile Wallet" })).toBe("محفظة إلكترونية");
    expect(paymentMethodLabel(en, { type: "mobile_wallet", label: "Mobile Wallet" })).toBe("Mobile wallet");
  });

  it("recognises the default name whatever its case or spacing, in either language", () => {
    expect(paymentMethodLabel(ar, { type: "vodafone_cash", label: "  vodafone   cash " })).toBe("فودافون كاش");
    expect(paymentMethodLabel(en, { type: "vodafone_cash", label: "فودافون كاش" })).toBe("Vodafone Cash");
    expect(paymentMethodLabel(ar, { type: "instapay", label: "Instapay" })).toBe("إنستاباي");
  });

  it("uses the type's name when the label is empty", () => {
    expect(paymentMethodLabel(ar, { type: "instapay", label: "" })).toBe("إنستاباي");
    expect(paymentMethodLabel(en, { type: "instapay", label: null })).toBe("InstaPay");
  });

  it("shows a label the merchant wrote themselves exactly as written", () => {
    expect(paymentMethodLabel(ar, { type: "vodafone_cash", label: "Vodafone Cash - Ahmed" })).toBe("Vodafone Cash - Ahmed");
    expect(paymentMethodLabel(en, { type: "instapay", label: "حساب المحل على إنستاباي" })).toBe("حساب المحل على إنستاباي");
    // Another type's default name is still the merchant's own choice of words.
    expect(paymentMethodLabel(ar, { type: "mobile_wallet", label: "Vodafone Cash" })).toBe("Vodafone Cash");
  });

  it("names cash on delivery", () => {
    expect(paymentMethodLabel(ar, { type: "cash", label: null })).toBe("نقداً");
    expect(paymentMethodLabel(en, { type: "cash", label: "" })).toBe("Cash");
  });

  it("falls back to the label, then the raw type, for a type it has no name for", () => {
    expect(paymentMethodLabel(ar, { type: "crypto", label: "Bitcoin" })).toBe("Bitcoin");
    expect(paymentMethodLabel(ar, { type: "crypto", label: "" })).toBe("crypto");
  });
});
