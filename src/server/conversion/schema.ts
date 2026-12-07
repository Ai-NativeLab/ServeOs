import { pgTable, uuid, integer, timestamp, pgEnum, index, uniqueIndex } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { products } from "@/server/catalog/schema";
import { orders } from "@/server/ordering/schema";

/**
 * Merchant-chosen related products (conversion spec §4): shown as "goes well
 * with" on the product sheet and in the cart. A product with none falls back
 * to "often bought together", computed from completed orders (no table).
 */
export const productRelated = pgTable("product_related", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  productId: uuid("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  relatedProductId: uuid("related_product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  sortOrder: integer("sort_order").notNull().default(0),
}, (t) => [
  uniqueIndex("product_related_pair").on(t.productId, t.relatedProductId),
]);

export const conversionEventKindEnum = pgEnum("conversion_event_kind", ["cross_sell_added", "post_purchase_accepted"]);

/**
 * The uptake ledger (conversion spec §7): a real record per conversion a
 * tool caused — a suggested product that reached an order, a post-purchase
 * offer accepted. Written in the same transaction as the order.
 */
export const conversionEvents = pgTable("conversion_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  kind: conversionEventKindEnum("kind").notNull(),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  productId: uuid("product_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("conversion_events_tenant_kind").on(t.tenantId, t.kind, t.createdAt),
]);

export const orderLinkKindEnum = pgEnum("order_link_kind", ["post_purchase"]);

/**
 * An order placed from another (conversion spec §4): the post-purchase offer
 * creates a NEW order linked to the first — this base has no order-edit
 * rules. One link per order and kind: the offer is accepted at most once.
 */
export const orderLinks = pgTable("order_links", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  linkedOrderId: uuid("linked_order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  kind: orderLinkKindEnum("kind").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("order_links_once").on(t.orderId, t.kind),
]);

export type ProductRelated = typeof productRelated.$inferSelect;
export type ConversionEvent = typeof conversionEvents.$inferSelect;
export type OrderLink = typeof orderLinks.$inferSelect;
