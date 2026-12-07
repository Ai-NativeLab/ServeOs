import { describe, it, expect } from "vitest";
import { parseZoneForm } from "./zone-form";

const form = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
};

describe("parseZoneForm", () => {
  it("reads a zone, splitting areas on new lines and Latin or Arabic commas", () => {
    expect(parseZoneForm(form({
      nameEn: "Delta", nameAr: "الدلتا", areas: "Gharbia, Dakahlia\nSharqia،  Monufia\n\n",
      fee: "65", freeShippingThreshold: "", etaMinDays: "2", etaMaxDays: "4",
    }))).toEqual({
      nameEn: "Delta", nameAr: "الدلتا", areas: ["Gharbia", "Dakahlia", "Sharqia", "Monufia"],
      fee: "65", freeShippingThreshold: null, etaMinDays: 2, etaMaxDays: 4,
    });
  });

  it("passes unparseable day counts through as NaN, for the service to refuse", () => {
    const z = parseZoneForm(form({ nameEn: "x", nameAr: "x", areas: "a", fee: "1", etaMinDays: "", etaMaxDays: "two" }));
    expect(Number.isNaN(z.etaMinDays)).toBe(true);
    expect(Number.isNaN(z.etaMaxDays)).toBe(true);
  });

  it("treats a missing fee as free shipping, not as an error", () => {
    expect(parseZoneForm(form({ nameEn: "x", nameAr: "x", areas: "a", etaMinDays: "1", etaMaxDays: "1" })).fee).toBe("0");
  });
});
