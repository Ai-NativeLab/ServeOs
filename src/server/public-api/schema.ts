import { pgTable, uuid, text, timestamp, integer, jsonb, boolean, uniqueIndex, index, primaryKey } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";

/**
 * Public API keys. CONTROL PLANE, NOT RLS — like `pos_devices`: the tenant is
 * unknown until the key is resolved, so the lookup cannot run inside
 * withTenant. Every service query on this table filters by `tenant_id`
 * explicitly, and everything a resolved key then touches goes through
 * withTenant(key.tenantId).
 *
 * The raw key (`sos_<prefix>_<secret>`) is never stored: `prefix` is the
 * public, displayable half (unique — the lookup index) and `secretHash` is
 * sha256 of the full key, compared in constant time.
 */
export const apiKeys = pgTable("api_keys", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  prefix: text("prefix").notNull(),
  secretHash: text("secret_hash").notNull(),
  scopes: text("scopes").array().notNull(),
  createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("api_keys_prefix").on(t.prefix),
  index("api_keys_tenant").on(t.tenantId),
]);

/**
 * Fixed-window request counter per key. Control plane (keyed by key id, holds
 * no tenant data). One atomic upsert per request; old windows are swept by
 * the webhook worker tick.
 */
export const apiRateLimitWindows = pgTable("api_rate_limit_windows", {
  apiKeyId: uuid("api_key_id").notNull().references(() => apiKeys.id, { onDelete: "cascade" }),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  requestCount: integer("request_count").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.apiKeyId, t.windowStart] })]);

/**
 * Stored responses for `Idempotency-Key` replays. TENANT DATA (the stored body
 * is a product/order payload), so FORCE RLS — hand-appended to the migration.
 * `responseStatus` null = the first request is still running.
 */
export const apiIdempotencyKeys = pgTable("api_idempotency_keys", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  apiKeyId: uuid("api_key_id").notNull().references(() => apiKeys.id, { onDelete: "cascade" }),
  idempotencyKey: text("idempotency_key").notNull(),
  requestHash: text("request_hash").notNull(),
  responseStatus: integer("response_status"),
  responseBody: jsonb("response_body"),
  /** The personal-data view the original response was (entity type, ids, fields), re-recorded on every replay. */
  piiView: jsonb("pii_view").$type<{ entityType: "order" | "customer"; ids: string[]; fields: string[] }>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("api_idempotency_keys_key").on(t.apiKeyId, t.idempotencyKey),
  index("api_idempotency_keys_created").on(t.createdAt),
]);

/**
 * Fixed-window counters that are not per key: `tenant:<uuid>` (all of a
 * tenant's keys together) and `ip:<address>` (requests with a well-formed but
 * unknown key). Control plane like `api_rate_limit_windows`; swept hourly.
 */
export const apiRateBuckets = pgTable("api_rate_buckets", {
  bucket: text("bucket").notNull(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  requestCount: integer("request_count").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.bucket, t.windowStart] })]);

/**
 * Personal-data reads made with an API key, waiting to be folded into the
 * audit chain. The request path only INSERTs here (no chain lock, so an
 * integrator polling orders never queues behind placeOrder); the worker tick
 * appends one `customer.pii_viewed` event per row and deletes it. TENANT DATA
 * (FORCE RLS, hand-appended to the migration).
 */
export const apiPiiReads = pgTable("api_pii_reads", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  apiKeyId: uuid("api_key_id").notNull(),
  keyPrefix: text("key_prefix").notNull(),
  requestId: text("request_id").notNull(),
  entityType: text("entity_type").notNull(),
  entityIds: jsonb("entity_ids").$type<string[]>().notNull(),
  fields: jsonb("fields").$type<string[]>().notNull(),
  replayed: boolean("replayed").notNull().default(false),
  fingerprint: jsonb("fingerprint").$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("api_pii_reads_tenant_created").on(t.tenantId, t.createdAt)]);

export type ApiKey = typeof apiKeys.$inferSelect;
