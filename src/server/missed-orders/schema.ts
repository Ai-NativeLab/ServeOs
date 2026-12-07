import { pgTable, pgEnum, uuid, text, timestamp, boolean, jsonb, date, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { orders } from "@/server/ordering/schema";
import { customers } from "@/server/customers/schema";
import type { CheckoutAnswer } from "@/lib/checkout-fields";

export const missedOrderStatusEnum = pgEnum("missed_order_status", ["open", "converted", "dismissed", "followed_up"]);
export const missedOrderReasonEnum = pgEnum("missed_order_reason", [
  "validation_failed", "refused", "abandoned",
  // Order protection (G6, #236): refusals by the store's own rules.
  "blocked_phone", "phone_limit", "phone_unconfirmed", "bot_suspected",
]);
export type MissedOrderStatus = (typeof missedOrderStatusEnum.enumValues)[number];
export type MissedOrderReason = (typeof missedOrderReasonEnum.enumValues)[number];

/**
 * Refusals by the store's own order protection (G6, #236). Kept so the
 * merchant sees them, but never followed up on WhatsApp (review fix): the
 * store itself refused the attempt.
 */
export const PROTECTION_REFUSAL_REASONS = ["blocked_phone", "phone_limit", "phone_unconfirmed", "bot_suspected"] as const satisfies readonly MissedOrderReason[];

export function isProtectionRefusal(reason: MissedOrderReason): boolean {
  return (PROTECTION_REFUSAL_REASONS as readonly MissedOrderReason[]).includes(reason);
}

/** One cart line as the shopper had it — enough to rebuild the cart and to place the order. */
export type MissedCartLine = {
  productId: string;
  variantId?: string;
  quantity: number;
  selectedOptionIds: string[];
  dimensions?: { lengthMm?: number; widthMm?: number; thicknessMm?: number };
  nameEn: string;
  nameAr: string;
  /** What the shopper saw per unit; informational — placement recomputes. */
  unitPrice: number;
};

export type MissedFormValues = {
  fulfillmentType?: "pickup" | "delivery";
  areaId?: string | null;
  areaName?: string | null;
  addressText?: string | null;
  notes?: string | null;
  paymentMethod?: string | null;
  /** A transfer's reference, so a conversion can keep the shopper's method (review fix). */
  paymentReference?: string | null;
  answers?: CheckoutAnswer[];
};

export type MissedSource = { locale?: "en" | "ar"; path?: string; referrerHost?: string | null };

/**
 * A checkout that did not become an order (G5, #228). Personal data: deleted
 * 30 days after capture unless converted (`purgeMissedOrders`). FORCE RLS.
 * See docs/moai/specs/2026-12-08-missed-orders-design.md.
 */
export const missedOrders = pgTable("missed_orders", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
  customerName: text("customer_name"),
  /** Normalised (`normalizePhone`). No phone, no record — null only once the
   *  record is converted and its personal data deleted (review fix). */
  phone: text("phone"),
  /** `phoneKey(phone)`: one shopper however the number was typed. Null with `phone`. */
  phoneKey: text("phone_key"),
  cart: jsonb("cart").$type<MissedCartLine[]>().notNull().default([]),
  formValues: jsonb("form_values").$type<MissedFormValues>().notNull().default({}),
  reason: missedOrderReasonEnum("reason").notNull(),
  reasonDetail: text("reason_detail"),
  source: jsonb("source").$type<MissedSource>().notNull().default({}),
  status: missedOrderStatusEnum("status").notNull().default("open"),
  /** Store-local date of the first capture: one open record per phone per day. */
  captureDay: date("capture_day").notNull(),
  /** The checkout session (from the server-signed checkout token) that entered
   *  the phone. Only that session ever writes this record. */
  sessionId: text("session_id"),
  /** A signed-in shopper, resolved from their session cookie at capture — never the body. */
  customerId: uuid("customer_id").references(() => customers.id, { onDelete: "set null" }),
  whatsappConsent: boolean("whatsapp_consent").notNull().default(false),
  /** The session whose own tick recorded the consent; a follow-up needs it to equal `session_id`. */
  consentSessionId: text("consent_session_id"),
  convertedOrderId: uuid("converted_order_id").references(() => orders.id, { onDelete: "set null" }),
  convertedAt: timestamp("converted_at", { withTimezone: true }),
  followUpDueAt: timestamp("follow_up_due_at", { withTimezone: true }),
  followedUpAt: timestamp("followed_up_at", { withTimezone: true }),
  followUpSkipReason: text("follow_up_skip_reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("missed_orders_open_per_session").on(t.tenantId, t.phoneKey, t.captureDay, t.sessionId).where(sql`status = 'open'`),
  index("missed_orders_phone_day").on(t.tenantId, t.phoneKey, t.captureDay),
  index("missed_orders_tenant_created").on(t.tenantId, t.createdAt),
  index("missed_orders_follow_up_due").on(t.tenantId, t.followUpDueAt).where(sql`followed_up_at IS NULL AND follow_up_skip_reason IS NULL`),
]);

export type MissedOrder = typeof missedOrders.$inferSelect;

/**
 * Cart links to a missed order (spec §5). One row per link, so a new link
 * never invalidates one already sent: each stays valid until it expires or
 * the record is converted. Only the token's sha256 is stored. FORCE RLS.
 */
export const missedOrderRestoreLinks = pgTable("missed_order_restore_links", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  missedOrderId: uuid("missed_order_id").notNull().references(() => missedOrders.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("missed_order_restore_links_token").on(t.tokenHash),
  index("missed_order_restore_links_record").on(t.tenantId, t.missedOrderId),
]);

export type MissedOrderRestoreLink = typeof missedOrderRestoreLinks.$inferSelect;

/**
 * Limits that must hold across EVERY store (missed-orders review): captures
 * per client address, and follow-ups per WhatsApp number. CONTROL-PLANE, like
 * `plan_enquiries`: no tenant and no row-level security, because the point is
 * to count across tenants. Holds a sha256 of the key, the kind and the time —
 * nothing a store owns. Rows older than two days are purged daily.
 */
export const platformRateEvents = pgTable("platform_rate_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  kind: text("kind").notNull(),
  keyHash: text("key_hash").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("platform_rate_events_kind_key_created").on(t.kind, t.keyHash, t.createdAt)]);
