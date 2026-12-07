import { describe, it, expect } from "vitest";
import { CONSENT_COOKIE, parseConsent, consentFromCookieHeader, consentCookieString, hasAdConsent, vendorCookieNames, withdrawalCookieWrites } from "./consent";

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

describe("withdrawing consent", () => {
  const header = "_fbp=fb.1.1.2; _fbc=fb.1.1.x; _ttp=abc; ttcsid=1; ttcsid_CABC=2; _tt_enable_cookie=1; _scid=s; _sctr=1; _ga=GA1.1.1; _ga_ABCD1234=GS1; serveos_consent=granted; serveos-locale=ar; serveos_vid=v; customer=c";

  it("finds the vendor cookies the storefront's tags set, and only those", () => {
    expect(vendorCookieNames(header).sort()).toEqual(
      ["_fbc", "_fbp", "_ga", "_ga_ABCD1234", "_scid", "_sctr", "_tt_enable_cookie", "_ttp", "ttcsid", "ttcsid_CABC"].sort(),
    );
  });

  it("expires each one on the host and on every parent domain a tag may have used", () => {
    const writes = withdrawalCookieWrites("_fbp=1; serveos_consent=granted", "shop.serveos.tech", true);
    expect(writes[0]).toBe(consentCookieString("denied", true));
    expect(writes.slice(1)).toEqual([
      "_fbp=; Path=/; Max-Age=0",
      "_fbp=; Path=/; Max-Age=0; Domain=shop.serveos.tech",
      "_fbp=; Path=/; Max-Age=0; Domain=serveos.tech",
    ]);
  });

  it("records the decline even when no vendor cookie exists", () => {
    expect(withdrawalCookieWrites("serveos_consent=granted", "s.serveos.localhost", false)).toEqual([consentCookieString("denied", false)]);
  });
});
