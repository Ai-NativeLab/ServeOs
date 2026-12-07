import { describe, it, expect } from "vitest";
import { VISITOR_COOKIE, parseVisitorId, visitorIdCookieString, ensureVisitorIdIn } from "./visitor";

describe("first-party visitor id", () => {
  it("accepts only a random UUID it could have issued", () => {
    expect(parseVisitorId("6abc82ca-4a3a-4391-98ba-0317a8471234")).toBe("6abc82ca-4a3a-4391-98ba-0317a8471234");
    expect(parseVisitorId("6ABC82CA-4A3A-4391-98BA-0317A8471234")).toBe("6abc82ca-4a3a-4391-98ba-0317a8471234");
    for (const bad of [undefined, null, "", "fb.1.1.2", "6abc82ca-4a3a-4391-98ba-0317a8471234; x=1"]) expect(parseVisitorId(bad)).toBeNull();
  });

  it("is a first-party cookie for this store's host only, kept 13 months", () => {
    const s = visitorIdCookieString("6abc82ca-4a3a-4391-98ba-0317a8471234", true);
    expect(s).toBe(`${VISITOR_COOKIE}=6abc82ca-4a3a-4391-98ba-0317a8471234; Path=/; Max-Age=${395 * 24 * 60 * 60}; SameSite=Lax; Secure`);
    expect(s).not.toContain("Domain=");
  });

  it("is issued on the first visit and kept on later ones", () => {
    const jar = { cookie: "" };
    const first = ensureVisitorIdIn(jar, false, () => "6abc82ca-4a3a-4391-98ba-0317a8471234");
    expect(first).toBe("6abc82ca-4a3a-4391-98ba-0317a8471234");
    expect(jar.cookie).toContain(`${VISITOR_COOKIE}=6abc82ca-4a3a-4391-98ba-0317a8471234`);
    const kept = { cookie: `a=1; ${VISITOR_COOKIE}=11111111-2222-4333-8444-555555555555` };
    expect(ensureVisitorIdIn(kept, false, () => "never")).toBe("11111111-2222-4333-8444-555555555555");
    expect(kept.cookie).toBe(`a=1; ${VISITOR_COOKIE}=11111111-2222-4333-8444-555555555555`);
  });
});
