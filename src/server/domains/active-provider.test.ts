import { describe, it, expect } from "vitest";
import { activeDomainProvider } from "./active-provider";

describe("activeDomainProvider", () => {
  it("is null when nothing is configured", () => {
    expect(activeDomainProvider({})).toBeNull();
    expect(activeDomainProvider({ VERCEL_DOMAINS_TOKEN: "x" })).toBeNull();
    expect(activeDomainProvider({ VERCEL_DOMAINS_PROJECT_ID: "prj" })).toBeNull();
  });

  it("uses the fake when asked, even with Vercel credentials present", () => {
    expect(activeDomainProvider({ DOMAIN_PROVIDER: "fake", VERCEL_DOMAINS_TOKEN: "x", VERCEL_DOMAINS_PROJECT_ID: "p" })?.key).toBe("fake");
  });

  it("uses Vercel when its token and project are set, without exposing the token", () => {
    const p = activeDomainProvider({ VERCEL_DOMAINS_TOKEN: "secret-token-value", VERCEL_DOMAINS_PROJECT_ID: "prj_1" });
    expect(p?.key).toBe("vercel");
    expect(JSON.stringify(p)).not.toContain("secret-token-value");
  });
});
