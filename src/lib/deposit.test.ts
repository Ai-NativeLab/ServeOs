import { describe, it, expect } from "vitest";
import { computeDeposit, depositApplies, balanceDue, type DepositPolicyTerms } from "./deposit";

const policy = (over: Partial<DepositPolicyTerms> = {}): DepositPolicyTerms => ({
  enabled: true, percent: 20, minOrderTotal: null, appliesToPickup: true, appliesToDelivery: true, ...over,
});

describe("computeDeposit", () => {
  it("takes the percentage of the total, rounded to whole currency units", () => {
    expect(computeDeposit("1234.56", 20)).toBe("247.00"); // 246.912 → 247
    expect(computeDeposit("100.00", 20)).toBe("20.00");
    expect(computeDeposit("57.50", 30)).toBe("17.00"); // 17.25 → 17
  });

  it("rounds half up on integer minor units", () => {
    expect(computeDeposit("125.00", 50)).toBe("63.00"); // 62.5 → 63
    expect(computeDeposit("2.50", 20)).toBe("1.00"); // 0.5 → 1
    expect(computeDeposit("100.10", 10)).toBe("10.00"); // 10.01 → 10
    // 0.29 * 100 is not 29 in floating point; the digits are used instead.
    expect(computeDeposit("1000.29", 50)).toBe("500.00"); // 500.145 → 500
  });

  it("is null when the rounded deposit is zero or would cover the whole total", () => {
    expect(computeDeposit("0.29", 50)).toBeNull(); // 0.145 → 0
    expect(computeDeposit("5.00", 95)).toBeNull(); // 4.75 → 5 = total
    expect(computeDeposit("0.00", 20)).toBeNull();
  });

  it("refuses a percentage outside 1–99 and a malformed total", () => {
    expect(() => computeDeposit("100.00", 0)).toThrow();
    expect(() => computeDeposit("100.00", 100)).toThrow();
    expect(() => computeDeposit("100.00", 12.5)).toThrow();
    expect(() => computeDeposit("-1.00", 20)).toThrow();
    expect(() => computeDeposit("abc", 20)).toThrow();
  });
});

describe("depositApplies", () => {
  const web = { channel: "web" as const, fulfillmentType: "pickup" as const, total: "200.00" };

  it("applies to a web order when the policy is enabled", () => {
    expect(depositApplies(policy(), web)).toBe(true);
  });

  it("never applies without an enabled policy", () => {
    expect(depositApplies(null, web)).toBe(false);
    expect(depositApplies(policy({ enabled: false }), web)).toBe(false);
  });

  it("applies only from the minimum order total (inclusive)", () => {
    expect(depositApplies(policy({ minOrderTotal: "200.00" }), web)).toBe(true);
    expect(depositApplies(policy({ minOrderTotal: "200.01" }), web)).toBe(false);
  });

  it("applies only to the chosen fulfilment types", () => {
    expect(depositApplies(policy({ appliesToPickup: false }), web)).toBe(false);
    expect(depositApplies(policy({ appliesToPickup: false }), { ...web, fulfillmentType: "delivery" })).toBe(true);
    expect(depositApplies(policy({ appliesToDelivery: false }), { ...web, fulfillmentType: "delivery" })).toBe(false);
  });

  it("never applies at the till or on WhatsApp", () => {
    expect(depositApplies(policy(), { ...web, channel: "pos" })).toBe(false);
    expect(depositApplies(policy(), { ...web, channel: "whatsapp" })).toBe(false);
  });
});

describe("balanceDue", () => {
  it("is the total less every tender received, never negative", () => {
    expect(balanceDue("1234.56", ["247.00"])).toBe("987.56");
    expect(balanceDue("100.00", ["20.00", "80.00"])).toBe("0.00");
    expect(balanceDue("100.00", [])).toBe("100.00");
    expect(balanceDue("100.00", ["120.00"])).toBe("0.00");
  });
});
