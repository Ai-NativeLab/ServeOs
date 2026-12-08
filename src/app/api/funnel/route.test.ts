import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { funnelEvents } from "@/server/funnel/schema";
import { issuePageToken } from "@/server/funnel/keys";
import { ADDRESS_EVENTS_PER_MINUTE } from "@/server/funnel/budget";
import { seedTrackingStore } from "@/server/tracking/test-helpers";
import { POST } from "./route";

const VID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";

type Opts = { origin?: string | null; cookies?: string; ip?: string; token?: string | null; noLength?: boolean };

function beacon(slug: string, payload: Record<string, unknown> | string, opts: Opts = {}) {
  const host = `${slug}.serveos.localhost:3000`;
  const headers: Record<string, string> = {
    host, "x-surface": "storefront", "x-tenant-slug": slug, "content-type": "text/plain;charset=UTF-8",
    cookie: opts.cookies ?? `serveos_vid=${VID}; serveos_fsid=${SID}`, "x-forwarded-for": opts.ip ?? "203.0.113.9",
  };
  const origin = opts.origin === undefined ? `http://${host}` : opts.origin;
  if (origin !== null) headers.origin = origin;
  const body = typeof payload === "string" ? payload : JSON.stringify({ ...payload, ...(opts.token ? { k: opts.token } : {}) });
  return POST(new NextRequest(`http://${host}/api/funnel`, { method: "POST", body, headers }));
}

/** A body sent as a stream with no Content-Length, as a chunked upload would be. */
function streamed(slug: string, bytes: number, token: string) {
  const host = `${slug}.serveos.localhost:3000`;
  const chunk = new TextEncoder().encode(JSON.stringify({ e: "visit", k: token, c: "x".repeat(bytes) }));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent > 0) return c.close();
      sent++;
      c.enqueue(chunk);
    },
  });
  return POST(new NextRequest(`http://${host}/api/funnel`, {
    method: "POST", body, duplex: "half",
    headers: { host, "x-surface": "storefront", "x-tenant-slug": slug, origin: `http://${host}`, cookie: `serveos_vid=${VID}; serveos_fsid=${SID}` },
  } as ConstructorParameters<typeof NextRequest>[1]));
}

async function stored(tenantId: string) {
  return withTenant(tenantId, (tx) => tx.select().from(funnelEvents).where(eq(funnelEvents.tenantId, tenantId)));
}

describe("POST /api/funnel", () => {
  it("records a visit for the page's session once, and stores a hash, never the visitor id", async () => {
    const { tenant } = await seedTrackingStore("bc-ok");
    const token = await issuePageToken(tenant.id, VID);
    expect((await beacon("bc-ok", { e: "visit", s: "Facebook", c: "Eid Sale" }, { token })).status).toBe(204);
    await beacon("bc-ok", { e: "visit" }, { token });
    const rows = await stored(tenant.id);
    expect(rows.map((r) => [r.event, r.sessionId, r.source, r.campaign])).toEqual([["visit", SID, "facebook", "eid_sale"]]);
    expect(rows[0].visitorHash).toBeTruthy();
    expect(JSON.stringify(rows)).not.toContain(VID);
  });

  it("starts a session only with a visit: another event without a session is recorded without one", async () => {
    const { tenant, pizza } = await seedTrackingStore("bc-session");
    const token = await issuePageToken(tenant.id, VID);
    const res = await beacon("bc-session", { e: "product_view", p: pizza.id }, { token, cookies: `serveos_vid=${VID}` });
    expect(res.headers.get("set-cookie") ?? "").not.toMatch(/serveos_fsid=/);
    const visit = await beacon("bc-session", { e: "visit" }, { token, cookies: `serveos_vid=${VID}` });
    const cookie = visit.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/serveos_fsid=[0-9a-f-]{36}/);
    expect(cookie).toMatch(/HttpOnly/i);
    const rows = await stored(tenant.id);
    expect(rows.find((r) => r.event === "product_view")!.sessionId).toBeNull();
    expect(rows.find((r) => r.event === "visit")!.sessionId).toBe(/serveos_fsid=([0-9a-f-]{36})/.exec(cookie)![1]);
  });

  it("refuses a forged flood: fresh visitor ids without a page token, or with another visitor's token, store nothing", async () => {
    const { tenant } = await seedTrackingStore("bc-flood");
    const real = await issuePageToken(tenant.id, VID);
    for (let i = 0; i < 25; i++) {
      const vid = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      await beacon("bc-flood", { e: "visit", s: `spam${i}`, c: `junk${i}` }, { cookies: `serveos_vid=${vid}`, ip: `198.51.100.${i}` });
      await beacon("bc-flood", { e: "visit", s: `spam${i}`, c: `junk${i}` }, { cookies: `serveos_vid=${vid}`, token: real, ip: `198.51.100.${i}` });
      await beacon("bc-flood", { e: "visit", s: "spam" }, { cookies: `serveos_vid=${vid}`, token: "1.forgedforgedforgedforgedforgedforgedforgedfo" });
    }
    expect(await stored(tenant.id)).toHaveLength(0);
  });

  it("stores nothing for another site's Origin, no Origin, an oversized body, no visitor id, a decline, or another surface", async () => {
    const { tenant, pizza } = await seedTrackingStore("bc-refuse");
    const token = await issuePageToken(tenant.id, VID);
    const body = { e: "product_view", p: pizza.id };
    await beacon("bc-refuse", body, { origin: "https://evil.example", token });
    await beacon("bc-refuse", body, { origin: "http://other.serveos.localhost:3000", token });
    await beacon("bc-refuse", body, { origin: null, token });
    await beacon("bc-refuse", { e: "visit", c: "x".repeat(2000) }, { token });
    await beacon("bc-refuse", body, { token, cookies: `serveos_fsid=${SID}` });
    await beacon("bc-refuse", body, { token, cookies: `serveos_vid=${VID}; serveos_fsid=${SID}; serveos_consent=denied` });
    const host = "bc-refuse.serveos.localhost:3000";
    await POST(new NextRequest(`http://${host}/api/funnel`, { method: "POST", body: JSON.stringify({ ...body, k: token }), headers: { host, "x-surface": "dashboard", origin: `http://${host}`, cookie: `serveos_vid=${VID}` } }));
    expect(await stored(tenant.id)).toHaveLength(0);

    await beacon("bc-refuse", body, { token });
    expect(await stored(tenant.id)).toHaveLength(1);
  });

  it("caps a body with no Content-Length before reading it whole", async () => {
    const { tenant } = await seedTrackingStore("bc-stream");
    const token = await issuePageToken(tenant.id, VID);
    expect((await streamed("bc-stream", 5000, token)).status).toBe(204);
    expect(await stored(tenant.id)).toHaveLength(0);
    await streamed("bc-stream", 10, token);
    expect(await stored(tenant.id)).toHaveLength(1);
  });

  it("drops a client address's beacons past its per-minute allowance, across instances (in Postgres)", async () => {
    const { tenant, pizza } = await seedTrackingStore("bc-addr");
    const token = await issuePageToken(tenant.id, VID);
    for (let i = 0; i < ADDRESS_EVENTS_PER_MINUTE; i++) await beacon("bc-addr", "junk", { ip: "198.51.100.7", token });
    await beacon("bc-addr", { e: "product_view", p: pizza.id }, { ip: "198.51.100.7", token });
    expect(await stored(tenant.id)).toHaveLength(0);
    await beacon("bc-addr", { e: "product_view", p: pizza.id }, { ip: "198.51.100.8", token });
    expect(await stored(tenant.id)).toHaveLength(1);
  });
});
