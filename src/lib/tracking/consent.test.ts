import { describe, it, expect } from "vitest";
import { CONSENT_COOKIE, parseConsent, consentFromCookieHeader, consentCookieString, hasAdConsent } from "./consent";

describe("advertising consent", () => {
  it("knows only the two recorded choices; anything else is undecided", () => {
    expect(parseConsent("granted")).toBe("granted");
    expect(parseConsent("denied")).toBe("denied");
    expect(parseConsent("yes")).toBeNull();
    expect(parseConsent(undefined)).toBeNull();
  });

  it("reads the choice out of a Cookie header", () => {
    expect(consentFromCookieHeader(`a=1; ${CONSENT_COOKIE}=granted; b=2`)).toBe("granted");
    expect(consentFromCookieHeader(`${CONSENT_COOKIE}x=granted`)).toBeNull();
    expect(consentFromCookieHeader("")).toBeNull();
    expect(consentFromCookieHeader(null)).toBeNull();
  });

  it("treats only an explicit acceptance as consent — undecided and declined both mean no", () => {
    expect(hasAdConsent("granted")).toBe(true);
    expect(hasAdConsent("denied")).toBe(false);
    expect(hasAdConsent(null)).toBe(false);
  });

  it("remembers the choice for a year, site-wide, Secure on https", () => {
    const s = consentCookieString("denied", true);
    expect(s).toContain(`${CONSENT_COOKIE}=denied`);
    expect(s).toContain("Path=/");
    expect(s).toContain(`Max-Age=${365 * 24 * 60 * 60}`);
    expect(s).toContain("SameSite=Lax");
    expect(s).toContain("Secure");
    expect(consentCookieString("granted", false)).not.toContain("Secure");
  });
});
