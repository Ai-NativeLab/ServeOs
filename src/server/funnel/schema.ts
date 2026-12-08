import { pgTable, uuid, text, timestamp, integer, date, numeric, pgEnum, index, uniqueIndex, primaryKey } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";

export const FUNNEL_EVENTS = ["visit", "product_view", "add_to_cart", "checkout_start", "order_placed", "order_completed"] as const;
export const funnelEventEnum = pgEnum("funnel_event", FUNNEL_EVENTS);
export type FunnelEventName = (typeof FUNNEL_EVENTS)[number];

/**
 * First-party funnel events (G14, spec A1–A2). Append-only; NOTHING here
 * identifies a person. The visitor is stored only as a per-day salted hash
 * (`./keys`; the salt is deleted two days later), the session id is a random
 * 30-minute id, the product and order ids are the store's own rows, and
 * `source` / `campaign` are normalised labels with anything that looks like an
 * email or a phone number dropped. No name, phone, email, address, IP or user
 * agent. Raw rows live 90 days; the daily rollups below never hold a visitor,
 * session or order id.
 */
export const funnelEvents = pgTable("funnel_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  event: funnelEventEnum("event").notNull(),
  visitorHash: text("visitor_hash"),
  sessionId: uuid("session_id"),
  // Deliberately no foreign keys: a deleted product or order must not take its
  // history with it (or block the delete), and this table is append-only.
  productId: uuid("product_id"),
  orderId: uuid("order_id"),
  source: text("source"),
  campaign: text("campaign"),
}, (t) => [
  index("funnel_events_tenant_time").on(t.tenantId, t.occurredAt),
  index("funnel_events_tenant_session").on(t.tenantId, t.sessionId),
  // A visit is a session start: at most one per session, enforced by the database.
  uniqueIndex("funnel_events_one_visit_per_session").on(t.tenantId, t.sessionId).where(sql`event = 'visit'`),
]);

export type FunnelEventRow = typeof funnelEvents.$inferSelect;

/**
 * One row per store per local day: sessions that STARTED that day reaching
 * each step (a session crossing midnight counts on the day it started), and the
 * raw event counts of that day. No ids of any kind.
 */
export const funnelDaily = pgTable("funnel_daily", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  day: date("day").notNull(),
  visits: integer("visits").notNull().default(0),
  viewSessions: integer("view_sessions").notNull().default(0),
  cartSessions: integer("cart_sessions").notNull().default(0),
  checkoutSessions: integer("checkout_sessions").notNull().default(0),
  orderSessions: integer("order_sessions").notNull().default(0),
  productViews: integer("product_views").notNull().default(0),
  addToCarts: integer("add_to_carts").notNull().default(0),
  checkoutStarts: integer("checkout_starts").notNull().default(0),
}, (t) => [uniqueIndex("funnel_daily_tenant_day").on(t.tenantId, t.day)]);

/** Visits per normalised source and campaign per local day (source report, spec A9). */
export const funnelSourceDaily = pgTable("funnel_source_daily", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  day: date("day").notNull(),
  source: text("source").notNull(),
  campaign: text("campaign").notNull().default(""),
  visits: integer("visits").notNull().default(0),
}, (t) => [uniqueIndex("funnel_source_daily_key").on(t.tenantId, t.day, t.source, t.campaign)]);

/** Product views and add-to-carts per product per local day. */
export const funnelProductDaily = pgTable("funnel_product_daily", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  day: date("day").notNull(),
  productId: uuid("product_id").notNull(),
  views: integer("views").notNull().default(0),
  addToCarts: integer("add_to_carts").notNull().default(0),
}, (t) => [uniqueIndex("funnel_product_daily_key").on(t.tenantId, t.day, t.productId)]);

/**
 * Web orders per local PLACEMENT day, source and campaign (spec A9): placed,
 * now completed, and net revenue — the goods value after discounts, excluding
 * VAT and delivery, minus the goods share of refunds — computed once from the
 * stored order and refund figures and recomputed when an order or refund of
 * that day changes. No order ids.
 */
export const funnelOrderDaily = pgTable("funnel_order_daily", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  day: date("day").notNull(),
  source: text("source").notNull(),
  campaign: text("campaign").notNull().default(""),
  ordersPlaced: integer("orders_placed").notNull().default(0),
  ordersCompleted: integer("orders_completed").notNull().default(0),
  netRevenue: numeric("net_revenue").notNull().default("0"),
}, (t) => [uniqueIndex("funnel_order_daily_key").on(t.tenantId, t.day, t.source, t.campaign)]);

/** Rollup progress and health per store (spec A8). */
export const funnelRollupState = pgTable("funnel_rollup_state", {
  tenantId: uuid("tenant_id").primaryKey().references(() => tenants.id, { onDelete: "cascade" }),
  /** Every day up to and including this one (store time zone) is rolled up. */
  rolledThrough: date("rolled_through"),
  /** Orders updated and refunds created after this were not yet re-rolled. */
  ordersCheckedAt: timestamp("orders_checked_at", { withTimezone: true }),
  /** Consecutive failed runs, the first failure's time, the last error's name. */
  failures: integer("failures").notNull().default(0),
  failingSince: timestamp("failing_since", { withTimezone: true }),
  lastError: text("last_error"),
  alertedAt: timestamp("alerted_at", { withTimezone: true }),
});

/** The funnel's per-day random keys (`./keys`). Platform-wide, not tenant data. */
export const funnelDayKeys = pgTable("funnel_day_keys", {
  day: date("day").primaryKey(),
  secret: text("secret").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Per-minute beacon budgets (`./budget`). Keys hold hashes, never an address or id. */
export const funnelRateBuckets = pgTable("funnel_rate_buckets", {
  key: text("key").notNull(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  count: integer("count").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.key, t.windowStart] })]);
