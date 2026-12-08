import { randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { FEED_FILES, FEED_VENDORS, type FeedVendor } from "@/lib/feeds/format";
import { productFeedRuns, productFeedSettings, type ProductFeedSettingsRow, type StoredSkippedItem } from "./schema";
import { rebuildFeed } from "./generate";
import { FeedBusyError } from "./errors";

export { FeedBusyError };

/**
 * Settings → Product feeds (S8, spec F5, F8, F9). Gated by `feeds:manage` at
 * every dashboard entry point. The feed key is the unguessable part of every
 * feed URL; it is shown to the owner but never written into an audit event.
 */

export type FeedRunView = { generatedAt: Date; itemCount: number; skippedCount: number; skipped: StoredSkippedItem[] };
export type FeedVendorView = { vendor: FeedVendor; file: string; enabled: boolean; run: FeedRunView | null };
export type FeedSettingsView = { feedKey: string | null; keyRotatedAt: Date | null; vendors: FeedVendorView[] };
export type FeedsEnabledInput = Record<FeedVendor, boolean>;

const ENABLED_COLUMN = { meta: "metaEnabled", google: "googleEnabled", tiktok: "tiktokEnabled" } as const;

const newFeedKey = () => randomBytes(32).toString("base64url");
export const FEED_KEY_RE = /^[A-Za-z0-9_-]{43}$/;

const actor = (tenantId: string, audit?: AuditActorInput) =>
  ({ tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() });

async function readSettings(tx: Tx, tenantId: string): Promise<ProductFeedSettingsRow | null> {
  const [row] = await tx.select().from(productFeedSettings).where(eq(productFeedSettings.tenantId, tenantId)).limit(1);
  return row ?? null;
}

export async function getFeedSettingsView(tenantId: string): Promise<FeedSettingsView> {
  return withTenant(tenantId, async (tx) => {
    const row = await readSettings(tx, tenantId);
    const runs = await tx.select().from(productFeedRuns).where(eq(productFeedRuns.tenantId, tenantId));
    return {
      feedKey: row?.feedKey ?? null,
      keyRotatedAt: row?.keyRotatedAt ?? null,
      vendors: FEED_VENDORS.map((vendor) => {
        const run = runs.find((r) => r.vendor === vendor);
        return {
          vendor, file: FEED_FILES[vendor], enabled: !!row?.[ENABLED_COLUMN[vendor]],
          run: run?.generatedAt
            ? { generatedAt: run.generatedAt, itemCount: run.itemCount, skippedCount: run.skippedCount, skipped: run.skipped }
            : null,
        };
      }),
    };
  });
}

export async function setFeedsEnabled(tenantId: string, input: FeedsEnabledInput, audit?: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const before = await readSettings(tx, tenantId);
    const next = { metaEnabled: !!input.meta, googleEnabled: !!input.google, tiktokEnabled: !!input.tiktok };
    const changed = FEED_VENDORS.filter((v) => !!before?.[ENABLED_COLUMN[v]] !== next[ENABLED_COLUMN[v]]);
    if (before) {
      await tx.update(productFeedSettings).set({ ...next, updatedAt: new Date() }).where(eq(productFeedSettings.id, before.id));
    } else {
      await tx.insert(productFeedSettings).values({ tenantId, feedKey: newFeedKey(), ...next });
    }
    const enabled = FEED_VENDORS.filter((v) => next[ENABLED_COLUMN[v]]);
    await recordAuditEvent(actor(tenantId, audit), {
      action: "feeds.settings_updated", entityType: "settings", entityId: "product_feeds",
      summary: enabled.length ? `Product feeds on: ${enabled.join(", ")}` : "Product feeds off",
      metadata: { enabled, changed, roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
  });
}

/** A new key: every feed URL changes and the old ones answer 404 at once. */
export async function rotateFeedKey(tenantId: string, audit?: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const before = await readSettings(tx, tenantId);
    const now = new Date();
    if (before) {
      await tx.update(productFeedSettings).set({ feedKey: newFeedKey(), keyRotatedAt: now, updatedAt: now })
        .where(eq(productFeedSettings.id, before.id));
    } else {
      await tx.insert(productFeedSettings).values({ tenantId, feedKey: newFeedKey() });
    }
    await recordAuditEvent(actor(tenantId, audit), {
      action: "feeds.key_rotated", entityType: "settings", entityId: "product_feeds",
      summary: "Product feed URLs rotated",
      // Never the key: it is the URL's secret part.
      metadata: { roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
  });
}

/** True when `key` is this store's feed key (constant-time) and the vendor is on. */
export async function feedRequestAllowed(tenantId: string, key: string, vendor: FeedVendor): Promise<boolean> {
  if (!FEED_KEY_RE.test(key)) return false;
  const row = await withTenant(tenantId, (tx) => readSettings(tx, tenantId));
  if (!row || !row[ENABLED_COLUMN[vendor]]) return false;
  const a = Buffer.from(row.feedKey);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The owner's "Refresh now": generate at once and record that they did. It
 * takes the same rebuild lease as a feed fetch, so it never builds alongside
 * one; while a fetch holds it the owner is told to try again (FeedBusyError).
 */
export async function refreshFeed(tenantId: string, vendor: FeedVendor, audit?: AuditActorInput): Promise<FeedRunView> {
  const run = await rebuildFeed(tenantId, vendor);
  if (!run) throw new FeedBusyError();
  await withTenant(tenantId, (tx) => recordAuditEvent(actor(tenantId, audit), {
    action: "feeds.refreshed", entityType: "settings", entityId: `product_feeds:${vendor}`,
    summary: `${vendor} feed refreshed: ${run.itemCount} items, ${run.skippedCount} skipped`,
    metadata: { vendor, itemCount: run.itemCount, skippedCount: run.skippedCount, roleKey: audit?.roleKey ?? null },
    actorType: audit?.actorType,
  }, tx));
  return run;
}
