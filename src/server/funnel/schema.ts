import { pgTable, uuid, text, timestamp, integer, date, pgEnum, index, uniqueIndex } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";

export const FUNNEL_EVENTS = ["visit", "product_view", "add_to_cart", "checkout_start", "order_placed", "order_completed"] as const;
export const funnelEventEnum = pgEnum("funnel_event", FUNNEL_EVENTS);
export type FunnelEventName = (typeof FUNNEL_EVENTS)[number];

/**
 * First-party funnel events (G14, spec A1–A2). Append-only; NOTHING here
 * identifies a person — the visitor and session ids are random first-party
 * ids, the product and order ids are the store's own rows, and `source` /
 * `campaign` are campaign labels (visits only). No name, phone, email,
 * address, IP or user agent. Raw rows live 90 days, then only the daily
 * rollups below remain (`./retention`).
 */
export const funnelEvents = pgTable("funnel_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  event: funnelEventEnum("event").notNull(),
  visitorId: uuid("visitor_id"),
  sessionId: uuid("session_id"),
  // Deliberately no foreign keys: a deleted product or order must not take its
  // history with it (or block the delete), and this table is append-only.
  productId: uuid("product_id"),
  orderId: uuid("order_id"),
  source: text("source"),
  campaign: text("campaign"),
}, (t) => [
  index("funnel_events_tenant_time").on(t.tenantId, t.occurredAt),
  index("funnel_events_tenant_visitor_time").on(t.tenantId, t.visitorId, t.occurredAt),
]);

export type FunnelEventRow = typeof funnelEvents.$inferSelect;

/**
 * One row per store per closed day (in the store's time zone): how many
 * sessions reached each step, and the raw event counts.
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
  ordersPlaced: integer("orders_placed").notNull().default(0),
  ordersCompleted: integer("orders_completed").notNull().default(0),
}, (t) => [uniqueIndex("funnel_daily_tenant_day").on(t.tenantId, t.day)]);

/** Visits per source and campaign per closed day (source report, spec A9). */
export const funnelSourceDaily = pgTable("funnel_source_daily", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  day: date("day").notNull(),
  source: text("source").notNull(),
  campaign: text("campaign").notNull().default(""),
  visits: integer("visits").notNull().default(0),
}, (t) => [uniqueIndex("funnel_source_daily_key").on(t.tenantId, t.day, t.source, t.campaign)]);

/** Product views and add-to-carts per product per closed day. */
export const funnelProductDaily = pgTable("funnel_product_daily", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  day: date("day").notNull(),
  productId: uuid("product_id").notNull(),
  views: integer("views").notNull().default(0),
  addToCarts: integer("add_to_carts").notNull().default(0),
}, (t) => [uniqueIndex("funnel_product_daily_key").on(t.tenantId, t.day, t.productId)]);

/** Which closed days of a store are rolled up, so retention purges only those. */
export const funnelRollupState = pgTable("funnel_rollup_state", {
  tenantId: uuid("tenant_id").primaryKey().references(() => tenants.id, { onDelete: "cascade" }),
  /** Every day up to and including this one (store time zone) is rolled up. */
  rolledThrough: date("rolled_through").notNull(),
});
