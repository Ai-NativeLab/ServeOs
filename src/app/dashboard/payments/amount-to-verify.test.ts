import { describe, it, expect } from "vitest";
import { amountToVerify } from "./amount-to-verify";

describe("amountToVerify (#232 review)", () => {
  it("is the deposit on a deposit order, with the order total alongside for context", () => {
    // A shopper who correctly transferred 27.00 of a 136.80 order is not shown as owing 136.80.
    expect(amountToVerify({ depositAmount: "27.00", total: "136.80" })).toEqual({
      due: "27.00", label: "Deposit to verify", context: "of order total 136.80",
    });
  });

  it("is the whole total on an order without a deposit, with no second figure", () => {
    expect(amountToVerify({ depositAmount: null, total: "136.80" })).toEqual({ due: "136.80", label: "Amount to verify", context: null });
  });
});
