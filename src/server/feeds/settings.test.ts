import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { productFeedChunks, productFeedGenerations, productFeedRuns, productFeedSettings } from "./schema";
import { getFeedSettingsView, setFeedsEnabled, rotateFeedKey, feedRequestAllowed, refreshFeed, FeedBusyError } from "./settings";
import { seedFeedStore } from "./test-helpers";

async function seed(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", status: "active" }).returning();
  return t.id;
}
const audit = { actorUserId: null, actorType: "user" as const, fingerprint: emptyFingerprint(), roleKey: "owner" };

async function eventsFor(tenantId: string, action: string) {
  return withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));
}

describe("feed settings", () => {
  it("keeps every feed table inside its tenant (FORCE RLS)", async () => {
    const a = await seed("fs-a");
    const b = await seed("fs-b");
    const gen = crypto.randomUUID();
    await withTenant(a, async (tx) => {
      await tx.insert(productFeedSettings).values({ tenantId: a, feedKey: "k" });
      await tx.insert(productFeedRuns).values({ tenantId: a, vendor: "meta", generationId: gen });
      await tx.insert(productFeedChunks).values({ tenantId: a, vendor: "meta", generationId: gen, seq: 0, body: "<item/>" });
      await tx.insert(productFeedGenerations).values({ id: gen, tenantId: a, vendor: "meta", chunkCount: 1 });
    });
    for (const table of [productFeedSettings, productFeedRuns, productFeedChunks, productFeedGenerations]) {
      expect(await withTenant(b, (tx) => tx.select().from(table))).toHaveLength(0);
      expect(await withTenant(a, (tx) => tx.select().from(table))).toHaveLength(1);
      expect(await db.select().from(table)).toHaveLength(0);
    }
    await expect(withTenant(b, (tx) => tx.insert(productFeedSettings).values({ tenantId: a, feedKey: "x" }))).rejects.toThrow();
    await expect(withTenant(b, (tx) => tx.insert(productFeedChunks).values({ tenantId: a, vendor: "meta", generationId: gen, seq: 1, body: "" }))).rejects.toThrow();
  });

  it("shows nothing configured until the owner first saves", async () => {
    const a = await seed("fs-empty");
    const v = await getFeedSettingsView(a);
    expect(v.feedKey).toBeNull();
    expect(v.vendors.map((x) => [x.vendor, x.enabled, x.run])).toEqual([["meta", false, null], ["google", false, null], ["tiktok", false, null]]);
  });

  it("enables vendors with a fresh unguessable key and audits the change by name", async () => {
    const a = await seed("fs-enable");
    await setFeedsEnabled(a, { meta: true, google: false, tiktok: true }, audit);
    const v = await getFeedSettingsView(a);
    expect(v.feedKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(v.vendors.filter((x) => x.enabled).map((x) => x.vendor)).toEqual(["meta", "tiktok"]);
    const [ev] = await eventsFor(a, "feeds.settings_updated");
    expect(ev.metadata).toMatchObject({ enabled: ["meta", "tiktok"], changed: ["meta", "tiktok"] });
    expect(JSON.stringify(ev)).not.toContain(v.feedKey!);

    // Saving again keeps the key.
    await setFeedsEnabled(a, { meta: true, google: true, tiktok: false }, audit);
    expect((await getFeedSettingsView(a)).feedKey).toBe(v.feedKey);
  });

  it("rotates the key: the old URL stops working, the event never contains a key", async () => {
    const a = await seed("fs-rotate");
    await setFeedsEnabled(a, { meta: true, google: false, tiktok: false }, audit);
    const before = (await getFeedSettingsView(a)).feedKey!;
    expect(await feedRequestAllowed(a, before, "meta")).toBe(true);
    await rotateFeedKey(a, audit);
    const after = (await getFeedSettingsView(a)).feedKey!;
    expect(after).not.toBe(before);
    expect(await feedRequestAllowed(a, before, "meta")).toBe(false);
    expect(await feedRequestAllowed(a, after, "meta")).toBe(true);
    const [ev] = await eventsFor(a, "feeds.key_rotated");
    expect(JSON.stringify(ev)).not.toContain(before);
    expect(JSON.stringify(ev)).not.toContain(after);
  });

  it("refresh takes the rebuild lease: refused while another request is rebuilding, and gives it back after", async () => {
    const s = await seedFeedStore("fs-refresh-lease");
    const held = new Date(Date.now() + 5 * 60_000);
    const other = crypto.randomUUID();
    await withTenant(s.tenant.id, (tx) => tx.insert(productFeedRuns).values({ tenantId: s.tenant.id, vendor: "meta", leaseUntil: held, leaseToken: other }));
    await expect(refreshFeed(s.tenant.id, "meta", audit)).rejects.toBeInstanceOf(FeedBusyError);
    expect(await eventsFor(s.tenant.id, "feeds.refreshed")).toHaveLength(0);

    await withTenant(s.tenant.id, (tx) => tx.update(productFeedRuns).set({ leaseUntil: null, leaseToken: null }));
    const run = await refreshFeed(s.tenant.id, "meta", audit);
    expect(run.itemCount).toBe(4);
    const [row] = await withTenant(s.tenant.id, (tx) => tx.select().from(productFeedRuns).where(eq(productFeedRuns.vendor, "meta")));
    expect(row).toMatchObject({ leaseUntil: null, leaseToken: null });
  });

  it("allows a request only for the right key and an enabled vendor", async () => {
    const a = await seed("fs-allow");
    expect(await feedRequestAllowed(a, "x".repeat(43), "meta")).toBe(false);
    await setFeedsEnabled(a, { meta: true, google: false, tiktok: false }, audit);
    const key = (await getFeedSettingsView(a)).feedKey!;
    expect(await feedRequestAllowed(a, key, "meta")).toBe(true);
    expect(await feedRequestAllowed(a, key, "google")).toBe(false);
    expect(await feedRequestAllowed(a, `${key.slice(0, 42)}A`, "meta")).toBe(key.endsWith("A"));
    expect(await feedRequestAllowed(a, "short", "meta")).toBe(false);
  });
});
