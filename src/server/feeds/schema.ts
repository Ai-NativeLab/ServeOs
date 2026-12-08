import { pgTable, uuid, text, timestamp, boolean, integer, bigint, jsonb, pgEnum, uniqueIndex, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";

export const productFeedVendorEnum = pgEnum("product_feed_vendor", ["meta", "google", "tiktok"]);

/**
 * One row per store that has opened Settings → Product feeds (S8, spec F5).
 * `feed_key` is the unguessable part of every feed URL — 32 random bytes,
 * base64url. It is shown to the owner (who must be able to copy the URL at any
 * time) and guards a read of the storefront's public catalog, not an account.
 * Rotating replaces it and every old URL stops answering.
 */
export const productFeedSettings = pgTable("product_feed_settings", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  feedKey: text("feed_key").notNull(),
  metaEnabled: boolean("meta_enabled").notNull().default(false),
  googleEnabled: boolean("google_enabled").notNull().default(false),
  tiktokEnabled: boolean("tiktok_enabled").notNull().default(false),
  keyRotatedAt: timestamp("key_rotated_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("product_feed_settings_tenant").on(t.tenantId)]);

export type ProductFeedSettingsRow = typeof productFeedSettings.$inferSelect;

export type StoredSkippedItem = { productId: string; name: string; reason: string };

/**
 * The current generation of one store's feed for one vendor (spec F6): which
 * chunks to serve, the catalog version they were built from, when, and what
 * was left out. `lease_until` lets one request regenerate while others serve
 * the previous generation. A cache, not a record — rewritten every hour.
 */
export const productFeedRuns = pgTable("product_feed_runs", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  vendor: productFeedVendorEnum("vendor").notNull(),
  generationId: uuid("generation_id"),
  previousGenerationId: uuid("previous_generation_id"),
  catalogVersion: bigint("catalog_version", { mode: "number" }).notNull().default(0),
  generatedAt: timestamp("generated_at", { withTimezone: true }),
  itemCount: integer("item_count").notNull().default(0),
  skippedCount: integer("skipped_count").notNull().default(0),
  /** The first 100 skipped items with their reason; `skipped_count` has the total. */
  skipped: jsonb("skipped").$type<StoredSkippedItem[]>().notNull().default([]),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  /** Who holds the lease: only that build may release it. */
  leaseToken: uuid("lease_token"),
  /** The store facts the generation was rendered with (name, host, language,
   *  currency); a change makes the feed stale at once. */
  contextKey: text("context_key"),
}, (t) => [uniqueIndex("product_feed_runs_tenant_vendor").on(t.tenantId, t.vendor)]);

export type ProductFeedRunRow = typeof productFeedRuns.$inferSelect;

/**
 * One built (or building) feed document (spec F6, F7). `chunk_count` is set
 * when the build finishes, so a stream knows exactly how many chunks the
 * document has and fails rather than closing early when one is missing.
 * `replaced_at` is when a newer generation became current: its chunks are kept
 * for the grace period measured from THEN, not from when it was built, so a
 * response that started streaming it just before is never cut short.
 */
export const productFeedGenerations = pgTable("product_feed_generations", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  vendor: productFeedVendorEnum("vendor").notNull(),
  /** Null while the build is still writing chunks. */
  chunkCount: integer("chunk_count"),
  itemCount: integer("item_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  replacedAt: timestamp("replaced_at", { withTimezone: true }),
}, (t) => [index("product_feed_generations_tenant_vendor").on(t.tenantId, t.vendor, t.replacedAt)]);

export type ProductFeedGenerationRow = typeof productFeedGenerations.$inferSelect;

/** Rendered feed items, bounded by item count and size, in `seq` order (spec F7). */
export const productFeedChunks = pgTable("product_feed_chunks", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  vendor: productFeedVendorEnum("vendor").notNull(),
  generationId: uuid("generation_id").notNull(),
  seq: integer("seq").notNull(),
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("product_feed_chunks_generation_seq").on(t.generationId, t.seq),
  index("product_feed_chunks_tenant_vendor").on(t.tenantId, t.vendor, t.createdAt),
]);
