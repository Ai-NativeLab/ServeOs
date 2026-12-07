import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { funnelEvents } from "@/server/funnel/schema";
import { resetAddressLimits, ADDRESS_EVENTS_PER_MINUTE } from "@/server/funnel/address-limit";
import { seedTrackingStore } from "@/server/tracking/test-helpers";
import { POST } from "./route";

const VID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";

function beacon(slug: string, body: string, opts: { origin?: string | null; cookies?: string; ip?: string } = {}) {
  const host = `${slug}.serveos.localhost:3000`;
  const headers: Record<string, string> = {
    host, "x-surface": "storefront", "x-tenant-slug": slug, "content-type": "text/plain;charset=UTF-8",
    cookie: opts.cookies ?? `serveos_vid=${VID}`, "x-forwarded-for": opts.ip ?? "203.0.113.9",
  };
  const origin = opts.origin === undefined ? `http://${host}` : opts.origin;
  if (origin !== null) headers.origin = origin;
  return POST(new NextRequest(`http://${host}/api/funnel`, { method: "POST", body, headers }));
}

async function stored(tenantId: string) {
  return withTenant(tenantId, (tx) => tx.select().from(funnelEvents).where(eq(funnelEvents.tenantId, tenantId)));
}

beforeEach(() => resetAddressLimits());

describe("POST /api/funnel", () => {
  it("records a visit, starts a 30-minute HttpOnly session, and counts the next page of that session as the same visit", async () => {
    const { tenant } = await seedTrackingStore("bc-ok");
    const res = await beacon("bc-ok", JSON.stringify({ e: "visit", s: "facebook", c: "eid" }));
    expect(res.status).toBe(204);
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/serveos_fsid=[0-9a-f-]{36}/);
    expect(cookie).toMatch(/Max-Age=1800/);
    expect(cookie).toMatch(/HttpOnly/i);
    const sid = /serveos_fsid=([0-9a-f-]{36})/.exec(cookie)![1];

    await beacon("bc-ok", JSON.stringify({ e: "visit" }), { cookies: `serveos_vid=${VID}; serveos_fsid=${sid}` });
    const rows = await stored(tenant.id);
    expect(rows.map((r) => [r.event, r.visitorId, r.sessionId, r.source, r.campaign])).toEqual([["visit", VID, sid, "facebook", "eid"]]);
  });

  it("stores nothing for another site's Origin, no Origin, an oversized body, no visitor id, or another surface", async () => {
    const { tenant, pizza } = await seedTrackingStore("bc-refuse");
    const body = JSON.stringify({ e: "product_view", p: pizza.id });
    const cookies = `serveos_vid=${VID}; serveos_fsid=${SID}`;
    expect((await beacon("bc-refuse", body, { origin: "https://evil.example", cookies })).status).toBe(204);
    await beacon("bc-refuse", body, { origin: "http://other.serveos.localhost:3000", cookies });
    await beacon("bc-refuse", body, { origin: null, cookies });
    await beacon("bc-refuse", JSON.stringify({ e: "visit", c: "x".repeat(2000) }), { cookies });
    await beacon("bc-refuse", body, { cookies: `serveos_fsid=${SID}` });
    const host = "bc-refuse.serveos.localhost:3000";
    await POST(new NextRequest(`http://${host}/api/funnel`, { method: "POST", body, headers: { host, "x-surface": "dashboard", origin: `http://${host}`, cookie: cookies } }));
    expect(await stored(tenant.id)).toHaveLength(0);

    await beacon("bc-refuse", body, { cookies });
    expect(await stored(tenant.id)).toHaveLength(1);
  });

  it("drops a client address's beacons past its per-minute allowance", async () => {
    const { tenant } = await seedTrackingStore("bc-addr");
    for (let i = 0; i < ADDRESS_EVENTS_PER_MINUTE; i++) {
      await beacon("bc-addr", "junk", { ip: "198.51.100.7" });
    }
    await beacon("bc-addr", JSON.stringify({ e: "visit" }), { ip: "198.51.100.7" });
    expect(await stored(tenant.id)).toHaveLength(0);
    await beacon("bc-addr", JSON.stringify({ e: "visit" }), { ip: "198.51.100.8" });
    expect(await stored(tenant.id)).toHaveLength(1);
  });
});
