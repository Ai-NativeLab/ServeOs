import { describe, it, expect } from "vitest";
import { createI18n } from "./index";
import { apiErrorMessage } from "./api-errors";

describe("apiErrorMessage", () => {
  const en = createI18n("en");
  const ar = createI18n("ar");

  it("words a refusal from the dictionary by its code, ignoring the server's text", () => {
    const body = { code: "branch_not_accepting_orders", error: "This branch isn't accepting orders right now" };
    expect(apiErrorMessage(ar, body)).toBe("هذا الفرع لا يستقبل الطلبات حالياً");
    expect(apiErrorMessage(en, body)).toBe("This branch isn't accepting orders right now");
    // Even when the server answered in the wrong language.
    expect(apiErrorMessage(ar, { code: "server_error", error: "Something went wrong" })).toBe("حدث خطأ من جانبنا — يرجى المحاولة بعد قليل");
  });

  it("keeps the server's own wording for refusals that carry data", () => {
    // These name a product, an amount or a number format — the route already
    // answers them in the language the request declared.
    expect(apiErrorMessage(ar, { code: "out_of_stock", error: "\"كشري\" غير متوفر بالكمية المطلوبة" })).toBe("\"كشري\" غير متوفر بالكمية المطلوبة");
    expect(apiErrorMessage(ar, { code: "minimum_order_not_met", error: "الحد الأدنى للطلب هو 100" })).toBe("الحد الأدنى للطلب هو 100");
    expect(apiErrorMessage(en, { code: "rx_required", error: "Your cart contains prescription items — please sign in" })).toMatch(/prescription/);
  });

  it("never shows an Arabic shopper English text for a code it does not know", () => {
    expect(apiErrorMessage(ar, { code: "brand_new_code", error: "Some English sentence" })).toBe("حدث خطأ ما");
    expect(apiErrorMessage(ar, { error: "Invalid JSON" })).toBe("حدث خطأ ما");
    expect(apiErrorMessage(ar, null)).toBe("حدث خطأ ما");
    expect(apiErrorMessage(ar, {}, "order.cancelFailed")).toBe("تعذّر إلغاء الطلب.");
  });

  it("lets an English shopper read an unmapped English message", () => {
    expect(apiErrorMessage(en, { code: "brand_new_code", error: "Some English sentence" })).toBe("Some English sentence");
    expect(apiErrorMessage(en, {})).toBe("Something went wrong");
  });

  it("falls back to the generic line when a data-carrying refusal arrives without text", () => {
    expect(apiErrorMessage(ar, { code: "out_of_stock" })).toBe("حدث خطأ ما");
  });
});
