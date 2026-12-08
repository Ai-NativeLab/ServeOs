import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, lt, lte, ne, notExists, or, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { getCatalogVersion } from "@/server/catalog/version";
import { feedFooter, feedHeader, renderItem, type FeedVendor } from "@/lib/feeds/format";
import { getTenantById } from "@/server/tenancy/service";
import { feedBatch, feedContextKey, loadFeedContext, FEED_BATCH_SIZE } from "./catalog";
import { productFeedChunks, productFeedGenerations, productFeedRuns, type StoredSkippedItem } from "./schema";

/**
 * Feed cache, regeneration and streaming (S8, spec F6, F7).
 *
 * A generation is a `product_feed_generations` row plus its rendered chunks
 * (`product_feed_chunks`, bounded by item count and size); `product_feed_runs`
 * points at the current one. It is served while FRESH — built from the current
 * catalog version and store facts, and less than an hour old — and rebuilt by the first request
 * after that. One request at a time rebuilds (a lease with an owner token); the
 * others serve the previous generation.
 *
 * Everything here writes cache rows only and is reached by an anonymous feed
 * fetch, so it emits no audit event (allowlisted in `audit/coverage.ts`); the
 * owner's explicit refresh is audited in `./settings`.
 */
export const FEED_MAX_AGE_MS = 60 * 60_000;
export const FEED_LEASE_MS = 5 * 60_000;
/** A superseded generation is kept this long after it was REPLACED (not after
 *  it was built), so a response already streaming it is not cut short. */
export const FEED_GRACE_MS = 15 * 60_000;
/** A build that never published (its request died) is cleared after this. */
const FEED_ABANDONED_MS = FEED_MAX_AGE_MS;
/** One chunk holds at most this many items and this many bytes, so a stream
 *  holds one bounded chunk in memory whatever the catalog or variant count. */
export const FEED_CHUNK_MAX_ITEMS = 500;
export const FEED_CHUNK_MAX_BYTES = 512 * 1024;
const SKIPPED_KEPT = 100;

export type GeneratedFeed = { generationId: string; generatedAt: Date; itemCount: number; skippedCount: number; skipped: StoredSkippedItem[] };

export type RegenerateOptions = {
  now?: Date;
  /** Products read per catalog batch. */
  batchSize?: number;
  chunkMaxItems?: number;
  chunkMaxBytes?: number;
  /** The lease this build holds, released (only) by its own publish. */
  leaseToken?: string;
};

/** Build a new generation from the catalog and make it current. */
export async function regenerateFeed(tenantId: string, vendor: FeedVendor, opts: RegenerateOptions = {}): Promise<GeneratedFeed> {
  const now = opts.now ?? new Date();
  const maxItems = opts.chunkMaxItems ?? FEED_CHUNK_MAX_ITEMS;
  const maxBytes = opts.chunkMaxBytes ?? FEED_CHUNK_MAX_BYTES;
  // Read the version BEFORE the catalog: a write during generation bumps it,
  // so the next request rebuilds rather than keeping a half-old feed for an hour.
  const catalogVersion = await getCatalogVersion(tenantId);
  const ctx = await loadFeedContext(tenantId);
  const generationId = randomUUID();
  await withTenant(tenantId, (tx) => tx.insert(productFeedGenerations).values({ id: generationId, tenantId, vendor, createdAt: now }));

  let seq = 0;
  let buffer: string[] = [];
  let bufferBytes = 0;
  const flush = async () => {
    if (buffer.length === 0) return;
    const body = buffer.join("");
    const chunkSeq = seq++;
    buffer = [];
    bufferBytes = 0;
    await withTenant(tenantId, (tx) => tx.insert(productFeedChunks)
      .values({ tenantId, vendor, generationId, seq: chunkSeq, body, createdAt: now }));
  };

  let after: string | null = null;
  let itemCount = 0;
  let skippedCount = 0;
  const skipped: StoredSkippedItem[] = [];
  for (;;) {
    const batch = await feedBatch(ctx, after, opts.batchSize ?? FEED_BATCH_SIZE);
    for (const item of batch.items) {
      const rendered = renderItem(vendor, item);
      const bytes = Buffer.byteLength(rendered);
      if (buffer.length >= maxItems || (buffer.length > 0 && bufferBytes + bytes > maxBytes)) await flush();
      buffer.push(rendered);
      bufferBytes += bytes;
    }
    itemCount += batch.items.length;
    skippedCount += batch.skipped.length;
    for (const k of batch.skipped) if (skipped.length < SKIPPED_KEPT) skipped.push(k);
    if (batch.done) break;
    after = batch.lastProductId;
  }
  await flush();
  await publishGeneration(tenantId, vendor, {
    generationId, catalogVersion, now, itemCount, skippedCount, skipped, chunkCount: seq, leaseToken: opts.leaseToken ?? null,
    contextKey: ctx.contextKey,
  });
  return { generationId, generatedAt: now, itemCount, skippedCount, skipped };
}

async function publishGeneration(tenantId: string, vendor: FeedVendor, g: {
  generationId: string; catalogVersion: number; now: Date; itemCount: number; skippedCount: number;
  skipped: StoredSkippedItem[]; chunkCount: number; leaseToken: string | null; contextKey: string;
}): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const [before] = await tx.select({ generationId: productFeedRuns.generationId }).from(productFeedRuns)
      .where(and(eq(productFeedRuns.tenantId, tenantId), eq(productFeedRuns.vendor, vendor))).limit(1);
    const previous = before?.generationId ?? null;
    await tx.update(productFeedGenerations)
      .set({ chunkCount: g.chunkCount, itemCount: g.itemCount, publishedAt: g.now })
      .where(eq(productFeedGenerations.id, g.generationId));
    if (previous && previous !== g.generationId) {
      await tx.update(productFeedGenerations).set({ replacedAt: g.now })
        .where(and(eq(productFeedGenerations.id, previous), isNull(productFeedGenerations.replacedAt)));
    }
    const values = {
      generationId: g.generationId, previousGenerationId: previous, catalogVersion: g.catalogVersion,
      generatedAt: g.now, itemCount: g.itemCount, skippedCount: g.skippedCount, skipped: g.skipped,
      contextKey: g.contextKey,
    };
    // Only the build that holds the lease releases it; a build whose lease
    // expired and was taken over leaves the newer holder's lease alone.
    const ownLease = g.leaseToken ? sql`${productFeedRuns.leaseToken} = ${g.leaseToken}` : sql`false`;
    await tx.insert(productFeedRuns).values({ tenantId, vendor, ...values })
      .onConflictDoUpdate({
        target: [productFeedRuns.tenantId, productFeedRuns.vendor],
        set: {
          ...values,
          leaseUntil: sql`case when ${ownLease} then null else ${productFeedRuns.leaseUntil} end`,
          leaseToken: sql`case when ${ownLease} then null else ${productFeedRuns.leaseToken} end`,
        },
      });
    await dropExpiredGenerations(tx, tenantId, vendor, g.generationId, g.now);
  });
}

/**
 * Generations replaced more than the grace period ago, builds that never
 * published, and chunks that belong to no generation at all go; the current
 * generation never does.
 */
async function dropExpiredGenerations(tx: Tx, tenantId: string, vendor: FeedVendor, current: string, now: Date): Promise<void> {
  const graceEdge = new Date(now.getTime() - FEED_GRACE_MS);
  const abandonedEdge = new Date(now.getTime() - FEED_ABANDONED_MS);
  const expired = await tx.select({ id: productFeedGenerations.id }).from(productFeedGenerations).where(and(
    eq(productFeedGenerations.tenantId, tenantId), eq(productFeedGenerations.vendor, vendor),
    ne(productFeedGenerations.id, current),
    or(
      and(isNotNull(productFeedGenerations.replacedAt), lt(productFeedGenerations.replacedAt, graceEdge)),
      and(isNull(productFeedGenerations.publishedAt), lt(productFeedGenerations.createdAt, abandonedEdge)),
    ),
  ));
  const ids = expired.map((r) => r.id);
  if (ids.length > 0) {
    await tx.delete(productFeedChunks).where(inArray(productFeedChunks.generationId, ids));
    await tx.delete(productFeedGenerations).where(inArray(productFeedGenerations.id, ids));
  }
  await tx.delete(productFeedChunks).where(and(
    eq(productFeedChunks.tenantId, tenantId), eq(productFeedChunks.vendor, vendor),
    lt(productFeedChunks.createdAt, graceEdge),
    notExists(tx.select({ one: sql`1` }).from(productFeedGenerations).where(eq(productFeedGenerations.id, productFeedChunks.generationId))),
  ));
}

/** Take the rebuild lease for (store, vendor): its token, or null when another request holds it. */
async function claimRebuild(tenantId: string, vendor: FeedVendor, now: Date): Promise<string | null> {
  const until = new Date(now.getTime() + FEED_LEASE_MS);
  const token = randomUUID();
  const rows = await withTenant(tenantId, (tx) => tx.insert(productFeedRuns)
    .values({ tenantId, vendor, leaseUntil: until, leaseToken: token })
    .onConflictDoUpdate({
      target: [productFeedRuns.tenantId, productFeedRuns.vendor],
      set: { leaseUntil: until, leaseToken: token },
      setWhere: or(isNull(productFeedRuns.leaseUntil), lte(productFeedRuns.leaseUntil, now)),
    })
    .returning({ id: productFeedRuns.id }));
  return rows.length > 0 ? token : null;
}

/** Give back a lease this build holds (after a failed build); never another's. */
async function releaseRebuild(tenantId: string, vendor: FeedVendor, token: string): Promise<void> {
  await withTenant(tenantId, (tx) => tx.update(productFeedRuns).set({ leaseUntil: null, leaseToken: null })
    .where(and(eq(productFeedRuns.tenantId, tenantId), eq(productFeedRuns.vendor, vendor), eq(productFeedRuns.leaseToken, token))));
}

/**
 * Rebuild under the lease: the new generation, or null when another request is
 * already rebuilding this feed. A failed build gives its lease back.
 */
export async function rebuildFeed(tenantId: string, vendor: FeedVendor, now = new Date()): Promise<GeneratedFeed | null> {
  const token = await claimRebuild(tenantId, vendor, now);
  if (!token) return null;
  try {
    return await regenerateFeed(tenantId, vendor, { now, leaseToken: token });
  } catch (error) {
    await releaseRebuild(tenantId, vendor, token);
    throw error;
  }
}

/**
 * The generation a feed request should stream: the stored one while fresh,
 * otherwise a new one — or, while another request is rebuilding, the stored
 * one even if stale. Null only when there is nothing to serve yet (503).
 */
export async function serveFeed(tenantId: string, vendor: FeedVendor, now = new Date()): Promise<{ generationId: string } | null> {
  const [run] = await withTenant(tenantId, (tx) => tx.select({ run: productFeedRuns, chunkCount: productFeedGenerations.chunkCount })
    .from(productFeedRuns)
    .leftJoin(productFeedGenerations, eq(productFeedGenerations.id, productFeedRuns.generationId))
    .where(and(eq(productFeedRuns.tenantId, tenantId), eq(productFeedRuns.vendor, vendor))).limit(1));
  const version = await getCatalogVersion(tenantId);
  const tenant = await getTenantById(tenantId);
  // Only a generation whose build finished (chunk count known) can be served.
  const stored = run?.run.generationId && run.chunkCount !== null ? { generationId: run.run.generationId } : null;
  // Fresh: same catalog version, same store facts (name, host, language,
  // currency — not catalog writes, so they do not bump the version), < 1 hour.
  const fresh = !!stored && run.run.catalogVersion === version && !!run.run.generatedAt
    && !!tenant && run.run.contextKey === feedContextKey(tenant)
    && now.getTime() - run.run.generatedAt.getTime() < FEED_MAX_AGE_MS;
  if (fresh) return stored;
  try {
    const g = await rebuildFeed(tenantId, vendor, now);
    return g ? { generationId: g.generationId } : stored;
  } catch (error) {
    if (stored) {
      console.error("feed rebuild failed; serving the previous generation", { tenantId, vendor, error: error instanceof Error ? error.name : "unknown" });
      return stored;
    }
    throw error;
  }
}

/**
 * The feed document as a stream: header, the generation's chunks in order —
 * ONE chunk per pull, so memory is one bounded chunk deep — then the footer.
 *
 * The footer is written only after exactly `chunk_count` chunks. When a chunk
 * (or the generation) is missing the stream ERRORS instead: the HTTP response
 * is aborted without its terminating chunk and without `</rss>`, so the vendor
 * sees a failed fetch and retries, rather than reading a short but well-formed
 * file and dropping the missing products from the catalog.
 */
export function streamFeed(
  tenantId: string, vendor: FeedVendor, generationId: string, store: { title: string; link: string },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let chunkCount: number | null = null;
  let nextSeq = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (chunkCount === null) {
        const [gen] = await withTenant(tenantId, (tx) => tx.select({ chunkCount: productFeedGenerations.chunkCount })
          .from(productFeedGenerations)
          .where(and(eq(productFeedGenerations.tenantId, tenantId), eq(productFeedGenerations.id, generationId), eq(productFeedGenerations.vendor, vendor)))
          .limit(1));
        if (!gen || gen.chunkCount === null) {
          controller.error(new Error(`feed generation ${generationId} not found`));
          return;
        }
        chunkCount = gen.chunkCount;
        controller.enqueue(encoder.encode(feedHeader(vendor, store)));
        return;
      }
      if (nextSeq >= chunkCount) {
        controller.enqueue(encoder.encode(feedFooter(vendor)));
        controller.close();
        return;
      }
      const [row] = await withTenant(tenantId, (tx) => tx.select({ body: productFeedChunks.body })
        .from(productFeedChunks)
        .where(and(
          eq(productFeedChunks.tenantId, tenantId), eq(productFeedChunks.generationId, generationId),
          eq(productFeedChunks.seq, nextSeq),
        ))
        .limit(1));
      if (!row) {
        console.error("feed chunk missing; aborting the response", { tenantId, vendor, generationId, seq: nextSeq, chunkCount });
        controller.error(new Error(`feed chunk ${nextSeq} of ${chunkCount} missing`));
        return;
      }
      nextSeq += 1;
      controller.enqueue(encoder.encode(row.body));
    },
  });
}
