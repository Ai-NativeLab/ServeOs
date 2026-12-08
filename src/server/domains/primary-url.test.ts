import { describe, it, expect, afterEach, vi } from "vitest";
import { storePrimaryUrl, storePrimaryHost } from "./primary-url";

afterEach(() => vi.unstubAllEnvs());

const roma = { slug: "roma", customDomain: null, customDomainLive: false };
const live = { slug: "roma", customDomain: "www.mystore.com", customDomainLive: true };

describe("storePrimaryUrl", () => {
  it("is the slug address for a store without a custom domain — exactly as before", () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    expect(storePrimaryUrl(roma)).toBe("https://roma.serveos.tech");
    expect(storePrimaryUrl(roma, "/account/reset?token=abc")).toBe("https://roma.serveos.tech/account/reset?token=abc");
  });

  it("is the custom domain over HTTPS when it is live", () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    expect(storePrimaryUrl(live)).toBe("https://www.mystore.com");
    expect(storePrimaryUrl(live, "/order/tok")).toBe("https://www.mystore.com/order/tok");
    expect(storePrimaryUrl(live, "menu")).toBe("https://www.mystore.com/menu");
    // Even in local development: a live custom domain is always a TLS host.
    vi.stubEnv("ROOT_DOMAIN", "serveos.localhost");
    expect(storePrimaryUrl(live, "/")).toBe("https://www.mystore.com/");
  });

  it("falls back to the slug address while the custom domain is not live (pending, misconfigured, disabled)", () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    expect(storePrimaryUrl({ ...live, customDomainLive: false })).toBe("https://roma.serveos.tech");
  });

  it("keeps the dev port on the slug address", () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.localhost");
    vi.stubEnv("PORT", "3000");
    expect(storePrimaryUrl(roma, "/x")).toBe("http://roma.serveos.localhost:3000/x");
  });
});

describe("storePrimaryHost", () => {
  it("names the canonical host", () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    expect(storePrimaryHost(live)).toBe("www.mystore.com");
    expect(storePrimaryHost(roma)).toBe("roma.serveos.tech");
  });
});
