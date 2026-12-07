import { describe, it, expect } from "vitest";
import { ORDER_METHOD_TYPES, ORDER_METHOD_LABELS } from "./method-types";
import { paymentMethodEnum } from "@/server/ordering/schema";
import { OFFLINE_METHOD_TYPES } from "@/server/payments/offline/types";
import { GATEWAY_METHODS } from "@/server/payments/gateway/types";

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

  // #49: `card` and `wallet` are configured too — by connecting a gateway on
  // Settings → Online payments, not here. The guarantee is unchanged: every
  // non-cash method is configurable in exactly one place, so none can reach
  // checkout unconfigured or fall back to cash.
  it("covers every non-cash order payment method, so none is unconfigurable", () => {
    const configurable = [...ORDER_METHOD_TYPES, ...GATEWAY_METHODS].sort();
    expect(configurable).toEqual(paymentMethodEnum.enumValues.filter((m) => m !== "cash").sort());
    for (const m of GATEWAY_METHODS) expect(ORDER_METHOD_TYPES as readonly string[], m).not.toContain(m);
  });

  it("labels every method", () => {
    for (const type of ORDER_METHOD_TYPES) expect(ORDER_METHOD_LABELS[type]).toMatch(/\S/);
    expect(ORDER_METHOD_LABELS.bank).toBe("Bank transfer");
  });
});
