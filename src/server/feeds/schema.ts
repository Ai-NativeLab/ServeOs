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
}, (t) => [uniqueIndex("product_feed_runs_tenant_vendor").on(t.tenantId, t.vendor)]);

export type ProductFeedRunRow = typeof productFeedRuns.$inferSelect;

/** Rendered feed items, one row per catalog batch, in `seq` order (spec F7). */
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
