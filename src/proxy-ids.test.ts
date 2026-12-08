import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/server/tenancy/default-locale", () => ({ getTenantDefaultLocale: async () => "ar" }));

const { proxy } = await import("./proxy");

const VID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";

function page(path: string, cookie?: string) {
  vi.stubEnv("ROOT_DOMAIN", "serveos.localhost");
  const host = "roma.serveos.localhost:3000";
  return proxy(new NextRequest(`http://${host}${path}`, { headers: { host, ...(cookie ? { cookie } : {}), "x-serveos-vid": "spoofed", "x-serveos-fsid": "spoofed" } }));
}

/**
 * G14 (review): the server-rendered storefront page carries the first-party
 * visitor id and the funnel session, so its page token and its first beacons
 * share one session from the very first page.
 */
describe("proxy: first-party ids issued with the storefront page", () => {
  it("issues a visitor id and a 30-minute HttpOnly session on a first page and hands both to the page", async () => {
    const res = await page("/");
    const vid = res.headers.get("x-middleware-request-x-serveos-vid")!;
    const sid = res.headers.get("x-middleware-request-x-serveos-fsid")!;
    expect(vid).toMatch(/^[0-9a-f-]{36}$/);
    expect(sid).toMatch(/^[0-9a-f-]{36}$/);
    const cookies = res.headers.getSetCookie();
    const v = cookies.find((c) => c.startsWith("serveos_vid="))!;
    const s = cookies.find((c) => c.startsWith("serveos_fsid="))!;
    expect(v).toContain(vid);
    expect(v).not.toMatch(/HttpOnly/i); // the storefront script reads it (D16)
    expect(s).toContain(sid);
    expect(s).toMatch(/Max-Age=1800/);
    expect(s).toMatch(/HttpOnly/i);
  });

  it("keeps the browser's own ids, refreshes the session, and ignores ids a client sends as headers", async () => {
    const res = await page("/p/pizza", `serveos_vid=${VID}; serveos_fsid=${SID}`);
    expect(res.headers.get("x-middleware-request-x-serveos-vid")).toBe(VID);
    expect(res.headers.get("x-middleware-request-x-serveos-fsid")).toBe(SID);
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith("serveos_vid="))).toBe(false);
    expect(cookies.find((c) => c.startsWith("serveos_fsid="))).toContain(SID);
  });

  it("issues no funnel session to a browser that declined, and nothing for an API call", async () => {
    const declined = await page("/", `serveos_vid=${VID}; serveos_consent=denied`);
    expect(declined.headers.get("x-middleware-request-x-serveos-fsid")).toBeNull();
    expect(declined.headers.getSetCookie().some((c) => c.startsWith("serveos_fsid="))).toBe(false);
    const api = await page("/api/funnel");
    expect(api.headers.get("x-middleware-request-x-serveos-vid")).toBeNull();
    expect(api.headers.getSetCookie()).toEqual([]);
  });
});
