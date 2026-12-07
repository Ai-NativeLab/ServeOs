import { pgTable, pgEnum, uuid, text, timestamp, uniqueIndex, index, primaryKey } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";
import { products } from "@/server/catalog/schema";

export const backInStockStatusEnum = pgEnum("back_in_stock_status", ["open", "notified", "cancelled"]);

/**
 * G9 "tell me when it's back": one shopper address waiting on one product.
 * `open` until the product is published, live and in stock again, when ONE
 * email is queued and the request becomes `notified`; `cancelled` when the
 * address unsubscribes. The unsubscribe link's secret is minted when the
 * email is queued; only its sha256 is stored.
 */
export const backInStockRequests = pgTable("back_in_stock_requests", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  productId: uuid("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  /** Trimmed and lower-cased. */
  email: text("email").notNull(),
  customerId: uuid("customer_id"),
  /** The storefront language at request time — the email's language. */
  locale: text("locale").notNull().default("en"),
  status: backInStockStatusEnum("status").notNull().default("open"),
  unsubscribeHash: text("unsubscribe_hash"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  notifiedAt: timestamp("notified_at", { withTimezone: true }),
  closedAt: timestamp("closed_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("back_in_stock_open_unique").on(t.tenantId, t.productId, t.email).where(sql`status = 'open'`),
  index("back_in_stock_status_product").on(t.tenantId, t.status, t.productId),
  index("back_in_stock_email").on(t.tenantId, t.email, t.status),
]);

/** Addresses that unsubscribed at this store; keyed by sha256 of the address. */
export const backInStockOptouts = pgTable("back_in_stock_optouts", {
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  emailHash: text("email_hash").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.tenantId, t.emailHash] })]);

export type BackInStockRequest = typeof backInStockRequests.$inferSelect;
