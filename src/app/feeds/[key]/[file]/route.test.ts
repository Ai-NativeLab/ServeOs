import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { getFeedSettingsView, setFeedsEnabled } from "@/server/feeds/settings";
import { seedFeedStore, parseRssItems } from "@/server/feeds/test-helpers";
import { GET } from "./route";

const audit = { actorUserId: null, actorType: "user" as const, fingerprint: emptyFingerprint(), roleKey: "owner" };

function call(slug: string | null, key: string, file: string, surface = "storefront") {
  const headers: Record<string, string> = { "x-surface": surface, host: `${slug ?? "app"}.serveos.localhost:3000` };
  if (slug) headers["x-tenant-slug"] = slug;
  const req = new NextRequest(`http://${slug ?? "app"}.serveos.localhost:3000/feeds/${key}/${file}`, { headers });
  return GET(req, { params: Promise.resolve({ key, file }) });
}

describe("GET /feeds/<key>/<file>", () => {
  it("serves an enabled feed on the store's host, streamed, never indexed", async () => {
    const s = await seedFeedStore("rt-feed");
    await setFeedsEnabled(s.tenant.id, { meta: true, google: false, tiktok: true }, audit);
    const key = (await getFeedSettingsView(s.tenant.id)).feedKey!;

    const res = await call("rt-feed", key, "meta.xml");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    const items = parseRssItems(await res.text());
    expect(items.map((i) => i.id).sort()).toEqual([s.eligible.margherita.id, s.eligible.soldOut.id, s.eligible.small.id, s.eligible.large.id].sort());

    const csv = await call("rt-feed", key, "tiktok.csv");
    expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect((await csv.text()).split("\n")[0]).toMatch(/^sku_id,title,/);
  });

  it("answers 404 for a wrong key, a disabled vendor, an unknown file, another store's key or another surface", async () => {
    const s = await seedFeedStore("rt-a");
    const other = await seedFeedStore("rt-b");
    await setFeedsEnabled(s.tenant.id, { meta: true, google: false, tiktok: false }, audit);
    await setFeedsEnabled(other.tenant.id, { meta: true, google: false, tiktok: false }, audit);
    const key = (await getFeedSettingsView(s.tenant.id)).feedKey!;
    const otherKey = (await getFeedSettingsView(other.tenant.id)).feedKey!;

    expect((await call("rt-a", "A".repeat(43), "meta.xml")).status).toBe(404);
    expect((await call("rt-a", key, "google.xml")).status).toBe(404);
    expect((await call("rt-a", key, "meta.csv")).status).toBe(404);
    expect((await call("rt-a", otherKey, "meta.xml")).status).toBe(404);
    expect((await call(null, key, "meta.xml", "dashboard")).status).toBe(404);
    expect((await call("nope", key, "meta.xml")).status).toBe(404);
  });

  it("answers 404 once the store is suspended", async () => {
    const s = await seedFeedStore("rt-susp");
    await setFeedsEnabled(s.tenant.id, { meta: true, google: false, tiktok: false }, audit);
    const key = (await getFeedSettingsView(s.tenant.id)).feedKey!;
    await db.update(tenants).set({ status: "suspended" }).where(eq(tenants.id, s.tenant.id));
    expect((await call("rt-susp", key, "meta.xml")).status).toBe(404);
  });
});
