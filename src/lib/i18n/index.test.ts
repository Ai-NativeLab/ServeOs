import { describe, it, expect } from "vitest";
import { createI18n, dirFor, isLocale, localizedText, resolveStorefrontLocale, STOREFRONT_LOCALE_COOKIE } from "./index";

describe("createI18n", () => {
  it("looks a message up in the requested language", () => {
    expect(createI18n("en").t("cart.title")).toBe("Your cart");
    expect(createI18n("ar").t("cart.title")).toBe("سلتك");
  });

  it("fills placeholders", () => {
    expect(createI18n("en").t("order.title", { number: 42 })).toBe("Order #42");
    expect(createI18n("ar").t("order.title", { number: 42 })).toBe("طلب #42");
  });

  it("picks the plural form by count", () => {
    const { tn } = createI18n("en");
    expect(tn("product.itemCount", 1)).toBe("1 item");
    expect(tn("product.itemCount", 3)).toBe("3 items");
    expect(createI18n("ar").tn("product.itemCount", 1)).toBe("1 صنف");
    expect(createI18n("ar").tn("product.itemCount", 5)).toBe("5 أصناف");
  });

  it("formats money exactly as before in English", () => {
    expect(createI18n("en").money(120, "EGP")).toBe("EGP 120.00");
  });

  it("formats money with the Arabic currency name and Latin digits in Arabic", () => {
    const out = createI18n("ar").money(120, "EGP");
    expect(out).toContain("120.00");
    expect(out).toContain("ج.م");
    expect(out).not.toMatch(/[A-Za-z]/);
  });

  it("exposes the direction", () => {
    expect(createI18n("ar").dir).toBe("rtl");
    expect(createI18n("en").dir).toBe("ltr");
    expect(dirFor("ar")).toBe("rtl");
  });
});

describe("localizedText", () => {
  it("shows the Arabic field first in Arabic", () => {
    expect(localizedText("ar", "Margherita", "مارجريتا")).toBe("مارجريتا");
  });

  it("falls back to English when the Arabic field is empty", () => {
    expect(localizedText("ar", "Margherita", "")).toBe("Margherita");
    expect(localizedText("ar", "Margherita", "   ")).toBe("Margherita");
    expect(localizedText("ar", "Margherita", null)).toBe("Margherita");
  });

  it("shows English in English, falling back to Arabic only when English is empty", () => {
    expect(localizedText("en", "Margherita", "مارجريتا")).toBe("Margherita");
    expect(localizedText("en", "", "مارجريتا")).toBe("مارجريتا");
  });

  it("is empty when both are", () => {
    expect(localizedText("ar", null, undefined)).toBe("");
  });
});

describe("resolveStorefrontLocale", () => {
  it("honours the shopper's cookie over the store default", () => {
    expect(resolveStorefrontLocale("en", "ar")).toBe("en");
    expect(resolveStorefrontLocale("ar", "en")).toBe("ar");
  });

  it("falls back to the store's default locale without a cookie", () => {
    expect(resolveStorefrontLocale(undefined, "ar")).toBe("ar");
    expect(resolveStorefrontLocale(null, "en")).toBe("en");
  });

  it("ignores a cookie that is not a supported locale", () => {
    expect(resolveStorefrontLocale("fr", "ar")).toBe("ar");
    expect(resolveStorefrontLocale("<script>", "en")).toBe("en");
  });

  it("falls back to English when the store default is unknown", () => {
    expect(resolveStorefrontLocale(undefined, null)).toBe("en");
    expect(resolveStorefrontLocale(undefined, "fr")).toBe("en");
  });

  it("names its cookie", () => {
    expect(STOREFRONT_LOCALE_COOKIE).toBe("serveos-locale");
    expect(isLocale("ar")).toBe(true);
    expect(isLocale("de")).toBe(false);
  });
});
