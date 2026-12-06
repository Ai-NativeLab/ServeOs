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

  it("picks the English plural form by count", () => {
    const { tn } = createI18n("en");
    expect(tn("product.itemCount", 1)).toBe("1 item");
    expect(tn("product.itemCount", 0)).toBe("0 items");
    expect(tn("product.itemCount", 3)).toBe("3 items");
  });

  // Arabic has six plural categories. The two a one/other split gets wrong
  // are the dual (2) and the 11–99 range, which takes the singular noun.
  it("uses all six Arabic plural categories", () => {
    const { tn } = createI18n("ar");
    expect(tn("product.itemCount", 0)).toBe("لا أصناف");
    expect(tn("product.itemCount", 1)).toBe("صنف واحد");
    expect(tn("product.itemCount", 2)).toBe("صنفان");
    expect(tn("product.itemCount", 3)).toBe("3 أصناف");
    expect(tn("product.itemCount", 10)).toBe("10 أصناف");
    expect(tn("product.itemCount", 11)).toBe("11 صنفاً");
    expect(tn("product.itemCount", 99)).toBe("99 صنفاً");
    expect(tn("product.itemCount", 100)).toBe("100 صنف");
    expect(tn("product.itemCount", 102)).toBe("102 صنف");
    expect(tn("product.itemCount", 103)).toBe("103 أصناف");
    expect(tn("cart.viewCart", 2)).toBe("عرض السلة · صنفان");
    expect(tn("cart.viewCart", 11)).toBe("عرض السلة · 11 صنفاً");
  });

  it("counts minutes correctly in Arabic", () => {
    const { tn, t } = createI18n("ar");
    expect(tn("time.minutes", 1)).toBe("دقيقة واحدة");
    expect(tn("time.minutes", 2)).toBe("دقيقتان");
    expect(tn("time.minutes", 5)).toBe("5 دقائق");
    expect(tn("time.minutes", 35)).toBe("35 دقيقة");
    expect(tn("time.minutes", 120)).toBe("120 دقيقة");
    // A range takes the form of its upper bound.
    expect(tn("time.minutesRange", 10, { min: 5, max: 10 })).toBe("5–10 دقائق");
    expect(tn("time.minutesRange", 50, { min: 35, max: 50 })).toBe("35–50 دقيقة");
    expect(t("time.approx", { duration: tn("time.minutes", 35) })).toBe("~35 دقيقة");
  });

  it("keeps the English minutes strings as they were", () => {
    const { tn, t } = createI18n("en");
    expect(t("time.approx", { duration: tn("time.minutes", 35) })).toBe("~35 min");
    expect(t("time.approx", { duration: tn("time.minutesRange", 50, { min: 35, max: 50 }) })).toBe("~35–50 min");
    expect(t("checkout.areaOptionEta", { name: "Maadi", fee: "EGP 25.00", duration: tn("time.minutes", 35) }))
      .toBe("Maadi · fee EGP 25.00 · ~35 min");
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

  // Arabic is the platform's first language and the column default: when the
  // store's own answer is unavailable, that is the safer guess.
  it("falls back to Arabic when the store default is unknown", () => {
    expect(resolveStorefrontLocale(undefined, null)).toBe("ar");
    expect(resolveStorefrontLocale(undefined, "fr")).toBe("ar");
    expect(resolveStorefrontLocale("xx", undefined)).toBe("ar");
  });

  it("names its cookie", () => {
    expect(STOREFRONT_LOCALE_COOKIE).toBe("serveos-locale");
    expect(isLocale("ar")).toBe(true);
    expect(isLocale("de")).toBe(false);
  });
});
