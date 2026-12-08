import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { updateProduct } from "@/server/catalog/service";
import { productFeedChunks, productFeedRuns } from "./schema";
import { regenerateFeed, serveFeed, streamFeed, FEED_MAX_AGE_MS } from "./generate";
import { seedFeedStore, parseRssItems } from "./test-helpers";

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

async function chunkGenerations(tenantId: string) {
  const rows = await withTenant(tenantId, (tx) => tx.select({ g: productFeedChunks.generationId }).from(productFeedChunks));
  return new Set(rows.map((r) => r.g));
}

describe("feed generation and serving", () => {
  it("generates on the first request, records counts and skipped items, and streams the whole document", async () => {
    const s = await seedFeedStore("fg-first");
    const served = await serveFeed(s.tenant.id, "meta");
    expect(served).not.toBeNull();
    const [run] = await withTenant(s.tenant.id, (tx) => tx.select().from(productFeedRuns).where(eq(productFeedRuns.vendor, "meta")));
    expect(run).toMatchObject({ itemCount: 4, skippedCount: 4, generationId: served!.generationId });
    expect(run.skipped.map((k) => k.reason).sort()).toEqual(["missing_image", "missing_price", "prescription_only", "unit_priced"]);

    const doc = await readAll(streamFeed(s.tenant.id, "meta", served!.generationId, { title: "Roma Pizza", link: "https://x" }));
    expect(doc.startsWith("<?xml")).toBe(true);
    expect(doc.trimEnd().endsWith("</rss>")).toBe(true);
    expect(parseRssItems(doc)).toHaveLength(4);
  });

  it("streams a catalog written in many chunks in order", async () => {
    const s = await seedFeedStore("fg-chunks");
    // Chunks are bounded by item count (and size), not by catalog batch: one
    // item per chunk here, so the four items make four chunks.
    const run = await regenerateFeed(s.tenant.id, "tiktok", { batchSize: 1, chunkMaxItems: 1 });
    const gens = await withTenant(s.tenant.id, (tx) => tx.select().from(productFeedChunks)
      .where(and(eq(productFeedChunks.vendor, "tiktok"), eq(productFeedChunks.generationId, run.generationId))));
    expect(gens.length).toBe(4);
    const csv = await readAll(streamFeed(s.tenant.id, "tiktok", run.generationId, { title: "R", link: "https://x" }));
    const lines = csv.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^sku_id,/);
    expect(lines).toHaveLength(1 + 4);
  });

  it("bounds every chunk by size as well as by item count", async () => {
    const s = await seedFeedStore("fg-bytes");
    const run = await regenerateFeed(s.tenant.id, "meta", { chunkMaxBytes: 1200 });
    const rows = await withTenant(s.tenant.id, (tx) => tx.select().from(productFeedChunks)
      .where(eq(productFeedChunks.generationId, run.generationId)));
    expect(rows.length).toBeGreaterThan(1);
    for (const r of rows) {
      // A chunk only exceeds the bound when a single item alone does.
      const items = r.body.match(/<item>/g)!.length;
      if (items > 1) expect(Buffer.byteLength(r.body)).toBeLessThanOrEqual(1200);
    }
    const doc = await readAll(streamFeed(s.tenant.id, "meta", run.generationId, { title: "R", link: "https://x" }));
    expect(parseRssItems(doc)).toHaveLength(4);
  });

  it("serves the stored generation while fresh, and regenerates on a catalog change or after an hour", async () => {
    const s = await seedFeedStore("fg-fresh");
    const t0 = new Date();
    const first = await serveFeed(s.tenant.id, "google", t0);
    const again = await serveFeed(s.tenant.id, "google", new Date(t0.getTime() + 60_000));
    expect(again!.generationId).toBe(first!.generationId);

    await updateProduct(s.tenant.id, s.eligible.margherita.id, { nameEn: "Margherita DOC" });
    const afterChange = await serveFeed(s.tenant.id, "google", new Date(t0.getTime() + 120_000));
    expect(afterChange!.generationId).not.toBe(first!.generationId);

    const later = await serveFeed(s.tenant.id, "google", new Date(t0.getTime() + 120_000 + FEED_MAX_AGE_MS + 1_000));
    expect(later!.generationId).not.toBe(afterChange!.generationId);
  });

  it("regenerates at once when the store's name, currency or default language changes", async () => {
    const s = await seedFeedStore("fg-ctx");
    const changes: Partial<typeof tenants.$inferInsert>[] = [{ name: "Roma Trattoria" }, { currency: "SAR" }, { defaultLocale: "ar" }];
    for (const change of changes) {
      const before = (await serveFeed(s.tenant.id, "meta"))!.generationId;
      expect((await serveFeed(s.tenant.id, "meta"))!.generationId).toBe(before);
      await db.update(tenants).set(change).where(eq(tenants.id, s.tenant.id));
      expect((await serveFeed(s.tenant.id, "meta"))!.generationId, JSON.stringify(change)).not.toBe(before);
    }
  });

  it("while another request holds the lease, serves the previous generation, or nothing when there is none", async () => {
    const s = await seedFeedStore("fg-lease");
    const lease = new Date(Date.now() + 5 * 60_000);
    await withTenant(s.tenant.id, (tx) => tx.insert(productFeedRuns).values({ tenantId: s.tenant.id, vendor: "meta", leaseUntil: lease }));
    expect(await serveFeed(s.tenant.id, "meta")).toBeNull();

    const run = await regenerateFeed(s.tenant.id, "google");
    await withTenant(s.tenant.id, (tx) => tx.update(productFeedRuns).set({ leaseUntil: lease, catalogVersion: -1 }).where(eq(productFeedRuns.vendor, "google")));
    expect((await serveFeed(s.tenant.id, "google"))!.generationId).toBe(run.generationId);
  });

  it("a build releases only its own lease, never one another request took over", async () => {
    const s = await seedFeedStore("fg-own-lease");
    const held = new Date(Date.now() + 5 * 60_000);
    const theirs = crypto.randomUUID();
    await withTenant(s.tenant.id, (tx) => tx.insert(productFeedRuns).values({ tenantId: s.tenant.id, vendor: "meta", leaseUntil: held, leaseToken: theirs }));
    // A build whose own lease expired and was taken over publishes, but the
    // newer holder keeps its lease.
    await regenerateFeed(s.tenant.id, "meta", { leaseToken: crypto.randomUUID() });
    const lease = async () => (await withTenant(s.tenant.id, (tx) => tx.select().from(productFeedRuns).where(eq(productFeedRuns.vendor, "meta"))))[0];
    expect(await lease()).toMatchObject({ leaseToken: theirs });
    expect((await lease()).leaseUntil?.getTime()).toBe(held.getTime());
    await regenerateFeed(s.tenant.id, "meta", { leaseToken: theirs });
    expect(await lease()).toMatchObject({ leaseToken: null, leaseUntil: null });
  });

  it("keeps the current and previous generation and deletes older ones once they are 15 minutes old", async () => {
    const s = await seedFeedStore("fg-clean");
    const g1 = await regenerateFeed(s.tenant.id, "meta");
    const g2 = await regenerateFeed(s.tenant.id, "meta");
    // Recent superseded chunks survive (a response may still be streaming them).
    const g3 = await regenerateFeed(s.tenant.id, "meta");
    expect(await chunkGenerations(s.tenant.id)).toEqual(new Set([g1.generationId, g2.generationId, g3.generationId]));
    const g4 = await regenerateFeed(s.tenant.id, "meta", { now: new Date(Date.now() + 16 * 60_000) });
    expect(await chunkGenerations(s.tenant.id)).toEqual(new Set([g3.generationId, g4.generationId]));
  });

  it("keeps a superseded generation for 15 minutes after it was REPLACED, however old it is", async () => {
    // Review scenario: a vendor starts streaming g1 (an hour old) just before
    // g2 replaces it; a catalog change publishes g3 a minute later. g1 was
    // replaced one minute ago, so the vendor's response must still be whole.
    const s = await seedFeedStore("fg-grace");
    const t0 = Date.now();
    const min = 60_000;
    const g1 = await regenerateFeed(s.tenant.id, "meta", { now: new Date(t0) });
    const g2 = await regenerateFeed(s.tenant.id, "meta", { now: new Date(t0 + 60 * min) });
    const g3 = await regenerateFeed(s.tenant.id, "meta", { now: new Date(t0 + 61 * min) });
    const doc = await readAll(streamFeed(s.tenant.id, "meta", g1.generationId, { title: "R", link: "https://x" }));
    expect(parseRssItems(doc)).toHaveLength(4);
    expect(doc.trimEnd().endsWith("</rss>")).toBe(true);

    // 16 minutes after g1 was replaced it goes; g2 (replaced 15 minutes ago) stays.
    const g4 = await regenerateFeed(s.tenant.id, "meta", { now: new Date(t0 + 76 * min) });
    expect(await chunkGenerations(s.tenant.id)).toEqual(new Set([g2.generationId, g3.generationId, g4.generationId]));
  });

  it("fails the response instead of closing a feed that has a chunk missing", async () => {
    const s = await seedFeedStore("fg-missing");
    const run = await regenerateFeed(s.tenant.id, "google", { batchSize: 1, chunkMaxItems: 1 });
    await withTenant(s.tenant.id, (tx) => tx.delete(productFeedChunks)
      .where(and(eq(productFeedChunks.generationId, run.generationId), eq(productFeedChunks.seq, 1))));
    const reader = streamFeed(s.tenant.id, "google", run.generationId, { title: "R", link: "https://x" }).getReader();
    const decoder = new TextDecoder();
    let written = "";
    await expect((async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        written += decoder.decode(value);
      }
    })()).rejects.toThrow(/feed chunk 1 of 4 missing/);
    // The vendor never receives a closing footer, so it cannot mistake the
    // short file for the whole catalog.
    expect(written).not.toContain("</rss>");
  });

  it("fails the response when the generation itself is gone", async () => {
    const s = await seedFeedStore("fg-gone");
    const stream = streamFeed(s.tenant.id, "meta", crypto.randomUUID(), { title: "R", link: "https://x" });
    await expect(readAll(stream)).rejects.toThrow(/feed generation .* not found/);
  });
});
