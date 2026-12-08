import { describe, it, expect } from "vitest";
import { storefrontFunnelToken } from "./page-token";
import { verifyPageToken } from "./keys";

const T = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "active" };
const V = "11111111-1111-4111-8111-111111111111";
const S = "22222222-2222-4222-8222-222222222222";
const h = (entries: Record<string, string>) => new Headers(entries);

describe("the storefront page's funnel token", () => {
  it("is issued for the visitor the proxy declared, and verifies for that visitor only", async () => {
    const token = await storefrontFunnelToken(h({ "x-serveos-vid": V, "x-serveos-fsid": S }), T);
    expect(token).toBeTruthy();
    expect(await verifyPageToken(token, T.id, V)).toBe(true);
  });

  it("is not issued without a declared visitor, to a declined browser (no session), or for a store that is not live", async () => {
    expect(await storefrontFunnelToken(h({ "x-serveos-fsid": S }), T)).toBeNull();
    expect(await storefrontFunnelToken(h({ "x-serveos-vid": V }), T)).toBeNull();
    expect(await storefrontFunnelToken(h({ "x-serveos-vid": V, "x-serveos-fsid": S }), { ...T, status: "suspended" })).toBeNull();
    expect(await storefrontFunnelToken(h({ "x-serveos-vid": "nope", "x-serveos-fsid": S }), T)).toBeNull();
  });
});
