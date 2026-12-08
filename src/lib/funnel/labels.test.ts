import { describe, it, expect } from "vitest";
import { looksPersonal, normalizeCampaign, normalizeSource } from "./labels";

describe("funnel source and campaign labels", () => {
  it("lower-cases, trims and keeps a limited character set", () => {
    expect(normalizeCampaign("  Ramadan Sale!! 2026 ")).toBe("ramadan_sale_2026");
    expect(normalizeCampaign("EID-launch.v2")).toBe("eid-launch.v2");
    expect(normalizeCampaign("عرض   رمضان")).toBe("عرض_رمضان");
    expect(normalizeCampaign("<script>")).toBe("script");
    expect(normalizeCampaign("x".repeat(500))).toHaveLength(64);
    expect(normalizeCampaign("   ")).toBeNull();
    expect(normalizeCampaign(null)).toBeNull();
    expect(normalizeSource("Facebook")).toBe("facebook");
    expect(normalizeSource(null)).toBe("direct");
    expect(normalizeSource("%%%")).toBe("direct");
  });

  it("drops a value that looks like an email address or a phone number", () => {
    for (const v of ["ahmed@example.com", "promo AHMED.Ali@Mail.co.uk", "+20 101 234 5678", "01012345678", "(010) 1234-5678", "٠١٠١٢٣٤٥٦٧٨"]) {
      expect(looksPersonal(v), v).toBe(true);
      expect(normalizeCampaign(v), v).toBeNull();
    }
    expect(normalizeSource("ahmed@example.com")).toBe("direct");
    for (const v of ["eid2026", "summer_sale_50", "black-friday-2026-11"]) expect(looksPersonal(v), v).toBe(false);
  });
});
