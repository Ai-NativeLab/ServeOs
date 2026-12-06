import { describe, it, expect } from "vitest";
import { ORDER_METHOD_TYPES, ORDER_METHOD_LABELS } from "./method-types";
import { paymentMethodEnum } from "@/server/ordering/schema";
import { OFFLINE_METHOD_TYPES } from "@/server/payments/offline/types";

describe("configurable offline payment methods", () => {
  it("offers bank transfer alongside the wallets", () => {
    expect(ORDER_METHOD_TYPES).toEqual(["instapay", "vodafone_cash", "mobile_wallet", "bank"]);
  });

  // The bug this pins: `bank` was a known offline type but not an order
  // payment method, so a merchant-configured bank method would have fallen
  // back to cash at checkout without a word.
  it("offers only methods an order can actually be placed with", () => {
    for (const type of ORDER_METHOD_TYPES) {
      expect(paymentMethodEnum.enumValues, type).toContain(type);
      expect(OFFLINE_METHOD_TYPES, type).toContain(type);
    }
  });

  it("covers every non-cash order payment method, so none is unconfigurable", () => {
    expect([...ORDER_METHOD_TYPES].sort()).toEqual(paymentMethodEnum.enumValues.filter((m) => m !== "cash").sort());
  });

  it("labels every method", () => {
    for (const type of ORDER_METHOD_TYPES) expect(ORDER_METHOD_LABELS[type]).toMatch(/\S/);
    expect(ORDER_METHOD_LABELS.bank).toBe("Bank transfer");
  });
});
