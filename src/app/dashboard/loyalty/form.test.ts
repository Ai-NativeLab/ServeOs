import { describe, it, expect } from "vitest";
import { parseAdjustForm, parseLoyaltySettingsForm } from "./form";

const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };

describe("loyalty dashboard forms", () => {
  it("reads the settings, checkboxes off when absent", () => {
    expect(parseLoyaltySettingsForm(fd({
      pointsEnabled: "on", earnPoints: "2", earnPerAmount: "5", pointValue: "0.05", minRedeemPoints: "200", maxRedeemPercent: "30", expiryMonths: "6",
      tillSpendLimit: "150",
    }))).toEqual({
      creditEnabled: false, pointsEnabled: true, earnPoints: 2, earnPerAmount: "5", pointValue: "0.05", minRedeemPoints: 200, maxRedeemPercent: 30, expiryMonths: 6,
      tillSpendEnabled: false, tillSpendLimit: "150",
    });
    expect(parseLoyaltySettingsForm(fd({ tillSpendEnabled: "on", tillSpendLimit: "100.00" }))).toMatchObject({ tillSpendEnabled: true, tillSpendLimit: "100.00" });
  });
  it("signs an adjustment by its direction", () => {
    expect(parseAdjustForm(fd({ phone: "01012345678", currency: "credit", amount: "25", direction: "deduct", reason: "fix" })))
      .toEqual({ phone: "01012345678", currency: "credit", amount: -25, reason: "fix" });
    expect(parseAdjustForm(fd({ phone: "010", currency: "points", amount: "100", direction: "add", reason: "bday" })).amount).toBe(100);
    expect(Number.isNaN(parseAdjustForm(fd({ phone: "010", amount: "x" })).amount)).toBe(true);
  });
});
