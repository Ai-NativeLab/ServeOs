import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, isNull, lt, lte, notInArray, or } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getCatalogVersion } from "@/server/catalog/version";
import { feedFooter, feedHeader, renderItem, type FeedVendor } from "@/lib/feeds/format";
import { feedBatch, loadFeedContext, FEED_BATCH_SIZE } from "./catalog";
import { productFeedChunks, productFeedRuns, type StoredSkippedItem } from "./schema";

/**
 * Feed cache, regeneration and streaming (S8, spec F6, F7).
 *
 * A generation is a set of `product_feed_chunks` rows (rendered items, one per
 * catalog batch) under one id; `product_feed_runs` points at the current one.
 * It is served while FRESH — built from the current catalog version and less
 * than an hour old — and rebuilt by the first request after that. One request
 * at a time rebuilds (a lease); the others serve the previous generation.
 *
 * Everything here writes cache rows only and is reached by an anonymous feed
 * fetch, so it emits no audit event (allowlisted in `audit/coverage.ts`); the
 * owner's explicit refresh is audited in `./settings`.
 */
export const FEED_MAX_AGE_MS = 60 * 60_000;
export const FEED_LEASE_MS = 5 * 60_000;
/** A superseded generation outlives its replacement by this long, so a
 *  response already streaming it is not cut short. */
export const FEED_GRACE_MS = 15 * 60_000;
const SKIPPED_KEPT = 100;

export type GeneratedFeed = { generationId: string; generatedAt: Date; itemCount: number; skippedCount: number; skipped: StoredSkippedItem[] };

/** Build a new generation from the catalog and make it current. */
export async function regenerateFeed(
  tenantId: string, vendor: FeedVendor, opts: { now?: Date; batchSize?: number } = {},
): Promise<GeneratedFeed> {
  const now = opts.now ?? new Date();
  // Read the version BEFORE the catalog: a write during generation bumps it,
  // so the next request rebuilds rather than keeping a half-old feed for an hour.
  const catalogVersion = await getCatalogVersion(tenantId);
  const ctx = await loadFeedContext(tenantId);
  const generationId = randomUUID();
  let after: string | null = null;
  let seq = 0;
  let itemCount = 0;
  let skippedCount = 0;
  const skipped: StoredSkippedItem[] = [];
  for (;;) {
    const batch = await feedBatch(ctx, after, opts.batchSize ?? FEED_BATCH_SIZE);
    if (batch.items.length > 0) {
      const body = batch.items.map((i) => renderItem(vendor, i)).join("");
      const chunkSeq = seq++;
      await withTenant(tenantId, (tx) => tx.insert(productFeedChunks)
        .values({ tenantId, vendor, generationId, seq: chunkSeq, body, createdAt: now }));
    }
    itemCount += batch.items.length;
    skippedCount += batch.skipped.length;
    for (const k of batch.skipped) if (skipped.length < SKIPPED_KEPT) skipped.push(k);
    if (batch.done) break;
    after = batch.lastProductId;
  }
  await publishGeneration(tenantId, vendor, { generationId, catalogVersion, now, itemCount, skippedCount, skipped });
  return { generationId, generatedAt: now, itemCount, skippedCount, skipped };
}

async function publishGeneration(tenantId: string, vendor: FeedVendor, g: {
  generationId: string; catalogVersion: number; now: Date; itemCount: number; skippedCount: number; skipped: StoredSkippedItem[];
}): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const [before] = await tx.select({ generationId: productFeedRuns.generationId }).from(productFeedRuns)
      .where(and(eq(productFeedRuns.tenantId, tenantId), eq(productFeedRuns.vendor, vendor))).limit(1);
    const previous = before?.generationId ?? null;
    const values = {
      generationId: g.generationId, previousGenerationId: previous, catalogVersion: g.catalogVersion,
      generatedAt: g.now, itemCount: g.itemCount, skippedCount: g.skippedCount, skipped: g.skipped, leaseUntil: null,
    };
    await tx.insert(productFeedRuns).values({ tenantId, vendor, ...values })
      .onConflictDoUpdate({ target: [productFeedRuns.tenantId, productFeedRuns.vendor], set: values });
    // Older generations (and chunks of a build that never finished) go once
    // they are past the grace period; the current and previous ones stay.
    const keep = previous ? [g.generationId, previous] : [g.generationId];
    await tx.delete(productFeedChunks).where(and(
      eq(productFeedChunks.tenantId, tenantId), eq(productFeedChunks.vendor, vendor),
      notInArray(productFeedChunks.generationId, keep),
      lt(productFeedChunks.createdAt, new Date(g.now.getTime() - FEED_GRACE_MS)),
    ));
  });
}

/** Take the rebuild lease for (store, vendor); false when another request holds it. */
async function claimRebuild(tenantId: string, vendor: FeedVendor, now: Date): Promise<boolean> {
  const until = new Date(now.getTime() + FEED_LEASE_MS);
  const rows = await withTenant(tenantId, (tx) => tx.insert(productFeedRuns)
    .values({ tenantId, vendor, leaseUntil: until })
    .onConflictDoUpdate({
      target: [productFeedRuns.tenantId, productFeedRuns.vendor],
      set: { leaseUntil: until },
      setWhere: or(isNull(productFeedRuns.leaseUntil), lte(productFeedRuns.leaseUntil, now)),
    })
    .returning({ id: productFeedRuns.id }));
  return rows.length > 0;
}

async function releaseRebuild(tenantId: string, vendor: FeedVendor): Promise<void> {
  await withTenant(tenantId, (tx) => tx.update(productFeedRuns).set({ leaseUntil: null })
    .where(and(eq(productFeedRuns.tenantId, tenantId), eq(productFeedRuns.vendor, vendor))));
}

/**
 * The generation a feed request should stream: the stored one while fresh,
 * otherwise a new one — or, while another request is rebuilding, the stored
 * one even if stale. Null only when there is nothing to serve yet (503).
 */
export async function serveFeed(tenantId: string, vendor: FeedVendor, now = new Date()): Promise<{ generationId: string } | null> {
  const [run] = await withTenant(tenantId, (tx) => tx.select().from(productFeedRuns)
    .where(and(eq(productFeedRuns.tenantId, tenantId), eq(productFeedRuns.vendor, vendor))).limit(1));
  const version = await getCatalogVersion(tenantId);
  const stored = run?.generationId ? { generationId: run.generationId } : null;
  const fresh = !!stored && run.catalogVersion === version && !!run.generatedAt
    && now.getTime() - run.generatedAt.getTime() < FEED_MAX_AGE_MS;
  if (fresh) return stored;
  if (!(await claimRebuild(tenantId, vendor, now))) return stored;
  try {
    const g = await regenerateFeed(tenantId, vendor, { now });
    return { generationId: g.generationId };
  } catch (error) {
    await releaseRebuild(tenantId, vendor);
    if (stored) {
      console.error("feed rebuild failed; serving the previous generation", { tenantId, vendor, error: error instanceof Error ? error.name : "unknown" });
      return stored;
    }
    throw error;
  }
}

/**
 * The feed document as a stream: header, the generation's chunks in order
 * (read `chunksPerRead` at a time, so memory stays one read deep whatever the
 * catalog size), footer.
 */
export function streamFeed(
  tenantId: string, vendor: FeedVendor, generationId: string, store: { title: string; link: string },
  opts: { chunksPerRead?: number } = {},
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const per = opts.chunksPerRead ?? 20;
  let nextSeq = 0;
  let started = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!started) {
        started = true;
        controller.enqueue(encoder.encode(feedHeader(vendor, store)));
        return;
      }
      const rows = await withTenant(tenantId, (tx) => tx.select({ seq: productFeedChunks.seq, body: productFeedChunks.body })
        .from(productFeedChunks)
        .where(and(
          eq(productFeedChunks.tenantId, tenantId), eq(productFeedChunks.generationId, generationId),
          gte(productFeedChunks.seq, nextSeq),
        ))
        .orderBy(asc(productFeedChunks.seq))
        .limit(per));
      if (rows.length === 0) {
        controller.enqueue(encoder.encode(feedFooter(vendor)));
        controller.close();
        return;
      }
      nextSeq = rows[rows.length - 1].seq + 1;
      controller.enqueue(encoder.encode(rows.map((r) => r.body).join("")));
    },
  });
}

