import { describe, it, expect } from "vitest";
import { createI18n } from "@/lib/i18n";
import { paymentMethodEnum, paymentStatusEnum } from "@/server/ordering/schema";
import { orderPaymentLine } from "./order-payment";

describe("orderPaymentLine", () => {
  const en = createI18n("en");
  const ar = createI18n("ar");

  it("names the method the customer actually paid with", () => {
    expect(orderPaymentLine(en, { paymentMethod: "cash", paymentStatus: "unpaid" })).toBe("Cash · Unpaid");
    expect(orderPaymentLine(en, { paymentMethod: "vodafone_cash", paymentStatus: "pending_verification" })).toBe("Vodafone Cash · Awaiting confirmation");
    expect(orderPaymentLine(en, { paymentMethod: "instapay", paymentStatus: "paid" })).toBe("InstaPay · Paid");
    expect(orderPaymentLine(en, { paymentMethod: "bank", paymentStatus: "pending_verification" })).toBe("Bank transfer · Awaiting confirmation");
  });

  it("is written in Arabic for an Arabic shopper", () => {
    expect(orderPaymentLine(ar, { paymentMethod: "vodafone_cash", paymentStatus: "pending_verification" })).toBe("فودافون كاش · بانتظار التأكيد");
    expect(orderPaymentLine(ar, { paymentMethod: "bank", paymentStatus: "paid" })).toBe("تحويل بنكي · مدفوع");
  });

  it("has wording for every payment method and status the database can hold", () => {
    for (const method of paymentMethodEnum.enumValues) {
      for (const status of paymentStatusEnum.enumValues) {
        for (const i18n of [en, ar]) {
          const line = orderPaymentLine(i18n, { paymentMethod: method, paymentStatus: status });
          expect(line, `${method}/${status}`).not.toMatch(/undefined|_/);
        }
        expect(orderPaymentLine(ar, { paymentMethod: method, paymentStatus: status })).not.toMatch(/[A-Za-z]/);
      }
    }
  });
});
