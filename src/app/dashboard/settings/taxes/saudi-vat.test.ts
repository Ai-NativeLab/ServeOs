import { describe, it, expect } from "vitest";
import { saudiVatWarning, SAUDI_STANDARD_VAT_RATE } from "./saudi-vat";
import { defaultVatRate } from "@/server/tenancy/settings";

const pricing = (over: Partial<{ vatEnabled: boolean; vatRate: number }> = {}) => ({ vatEnabled: true, vatRate: 15, ...over });

describe("Saudi VAT readiness on the tax settings page", () => {
  it("defaults a Saudi tenant to the 15% standard rate", () => {
    expect(defaultVatRate("SA")).toBe(15);
    expect(SAUDI_STANDARD_VAT_RATE).toBe(15);
  });

  it("says nothing for a Saudi tenant charging 15% VAT", () => {
    expect(saudiVatWarning("SA", pricing())).toBeNull();
  });

  it("warns a Saudi tenant that has VAT switched off", () => {
    expect(saudiVatWarning("SA", pricing({ vatEnabled: false }))).toMatch(/VAT is switched off/);
  });

  it("warns a Saudi tenant whose rate is not 15%", () => {
    expect(saudiVatWarning("SA", pricing({ vatRate: 14 }))).toMatch(/14%.*15%/);
    expect(saudiVatWarning("SA", pricing({ vatRate: 0 }))).toMatch(/15%/);
  });

  it("never warns a tenant outside Saudi Arabia, whatever its settings", () => {
    expect(saudiVatWarning("EG", pricing({ vatRate: 14 }))).toBeNull();
    expect(saudiVatWarning("EG", pricing({ vatEnabled: false }))).toBeNull();
    expect(saudiVatWarning(undefined, pricing({ vatEnabled: false }))).toBeNull();
  });
});
