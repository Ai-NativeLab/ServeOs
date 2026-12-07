import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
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
    const run = await regenerateFeed(s.tenant.id, "tiktok", { batchSize: 1 });
    const gens = await withTenant(s.tenant.id, (tx) => tx.select().from(productFeedChunks)
      .where(and(eq(productFeedChunks.vendor, "tiktok"), eq(productFeedChunks.generationId, run.generationId))));
    expect(gens.length).toBe(3); // only batches that produced items write a chunk
    const csv = await readAll(streamFeed(s.tenant.id, "tiktok", run.generationId, { title: "R", link: "https://x" }, { chunksPerRead: 1 }));
    const lines = csv.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^sku_id,/);
    expect(lines).toHaveLength(1 + 4);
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

  it("while another request holds the lease, serves the previous generation, or nothing when there is none", async () => {
    const s = await seedFeedStore("fg-lease");
    const lease = new Date(Date.now() + 5 * 60_000);
    await withTenant(s.tenant.id, (tx) => tx.insert(productFeedRuns).values({ tenantId: s.tenant.id, vendor: "meta", leaseUntil: lease }));
    expect(await serveFeed(s.tenant.id, "meta")).toBeNull();

    const run = await regenerateFeed(s.tenant.id, "google");
    await withTenant(s.tenant.id, (tx) => tx.update(productFeedRuns).set({ leaseUntil: lease, catalogVersion: -1 }).where(eq(productFeedRuns.vendor, "google")));
    expect((await serveFeed(s.tenant.id, "google"))!.generationId).toBe(run.generationId);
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
});
