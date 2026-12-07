import { describe, it, expect } from "vitest";
import { captureAttribution, sanitizeAttribution, deriveSource, ATTRIBUTION_LIMITS } from "./attribution";

describe("captureAttribution", () => {
  it("reads campaign parameters, click ids, an outside referrer and the landing path", () => {
    const a = captureAttribution(
      "https://roma.serveos.tech/?utm_source=facebook&utm_medium=paid&utm_campaign=ramadan&fbclid=AbC_123&product=x",
      "https://l.facebook.com/",
      1_700_000_000_000,
    );
    expect(a).toEqual({
      utmSource: "facebook", utmMedium: "paid", utmCampaign: "ramadan", utmTerm: null, utmContent: null,
      fbclid: "AbC_123", ttclid: null, gclid: null,
      referrer: "https://l.facebook.com/", landingPath: "/?utm_source=facebook&utm_medium=paid&utm_campaign=ramadan&fbclid=AbC_123&product=x",
      firstSeenAt: 1_700_000_000_000,
    });
  });

  it("ignores the store's own pages as a referrer", () => {
    expect(captureAttribution("https://roma.serveos.tech/checkout", "https://roma.serveos.tech/", 1).referrer).toBeNull();
  });
});

describe("sanitizeAttribution", () => {
  it("returns null for anything that is not an object or carries nothing", () => {
    expect(sanitizeAttribution(null)).toBeNull();
    expect(sanitizeAttribution("x")).toBeNull();
    expect(sanitizeAttribution({})).toBeNull();
    expect(sanitizeAttribution({ utmSource: 42 })).toBeNull();
  });

  it("bounds every value, strips control characters and keeps the click id's case", () => {
    const long = "a".repeat(1000);
    const s = sanitizeAttribution({
      utmSource: " Face\u0000book\n ", utmCampaign: long, fbclid: "AbC_123",
      referrer: "https://" + long, landingPath: "/" + long, firstSeenAt: 1_700_000_000_000,
    })!;
    expect(s.utmSource).toBe("Facebook");
    expect(s.utmCampaign).toHaveLength(ATTRIBUTION_LIMITS.param);
    expect(s.fbclid).toBe("AbC_123");
    expect(s.referrer!.length).toBeLessThanOrEqual(ATTRIBUTION_LIMITS.url);
    expect(s.landingPath!.length).toBeLessThanOrEqual(ATTRIBUTION_LIMITS.url);
    expect(s.firstSeenAt).toBe(1_700_000_000_000);
  });

  it("accepts only http(s) referrers and only paths for the landing page", () => {
    const s = sanitizeAttribution({ utmSource: "x", referrer: "javascript:alert(1)", landingPath: "https://evil.example/" })!;
    expect(s.referrer).toBeNull();
    expect(s.landingPath).toBeNull();
  });

  it("refuses a first-seen time in the future or before 2020", () => {
    expect(sanitizeAttribution({ utmSource: "x", firstSeenAt: Date.now() + 86_400_000 })!.firstSeenAt).toBeNull();
    expect(sanitizeAttribution({ utmSource: "x", firstSeenAt: 1000 })!.firstSeenAt).toBeNull();
  });
});

describe("deriveSource", () => {
  const base = { utmSource: null, utmMedium: null, utmCampaign: null, utmTerm: null, utmContent: null, fbclid: null, ttclid: null, gclid: null, referrer: null, landingPath: null, firstSeenAt: null };
  it("prefers utm_source, lower-cased", () => {
    expect(deriveSource({ ...base, utmSource: "Instagram", fbclid: "x" })).toBe("instagram");
  });
  it("falls back to the click id's network, then the referrer host, then direct", () => {
    expect(deriveSource({ ...base, fbclid: "x" })).toBe("facebook");
    expect(deriveSource({ ...base, ttclid: "x" })).toBe("tiktok");
    expect(deriveSource({ ...base, gclid: "x" })).toBe("google");
    expect(deriveSource({ ...base, referrer: "https://www.google.com/search?q=x" })).toBe("google.com");
    expect(deriveSource(null)).toBe("direct");
  });
});
