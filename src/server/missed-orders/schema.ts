import { pgTable, pgEnum, uuid, text, timestamp, boolean, jsonb, date, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { orders } from "@/server/ordering/schema";
import type { CheckoutAnswer } from "@/lib/checkout-fields";

export const missedOrderStatusEnum = pgEnum("missed_order_status", ["open", "converted", "dismissed", "followed_up"]);
export const missedOrderReasonEnum = pgEnum("missed_order_reason", ["validation_failed", "refused", "abandoned"]);
export type MissedOrderStatus = (typeof missedOrderStatusEnum.enumValues)[number];
export type MissedOrderReason = (typeof missedOrderReasonEnum.enumValues)[number];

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
  answers?: CheckoutAnswer[];
};

export type MissedSource = { locale?: "en" | "ar"; path?: string; referrerHost?: string | null; sessionId?: string };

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
  /** Normalised (`normalizePhone`). Never null: no phone, no record. */
  phone: text("phone").notNull(),
  /** `phoneKey(phone)`: one shopper however the number was typed. */
  phoneKey: text("phone_key").notNull(),
  cart: jsonb("cart").$type<MissedCartLine[]>().notNull().default([]),
  formValues: jsonb("form_values").$type<MissedFormValues>().notNull().default({}),
  reason: missedOrderReasonEnum("reason").notNull(),
  reasonDetail: text("reason_detail"),
  source: jsonb("source").$type<MissedSource>().notNull().default({}),
  status: missedOrderStatusEnum("status").notNull().default("open"),
  /** Store-local date of the first capture: one open record per phone per day. */
  captureDay: date("capture_day").notNull(),
  /** The client session id of the checkout page that last wrote this record. */
  sessionId: text("session_id"),
  whatsappConsent: boolean("whatsapp_consent").notNull().default(false),
  convertedOrderId: uuid("converted_order_id").references(() => orders.id, { onDelete: "set null" }),
  convertedAt: timestamp("converted_at", { withTimezone: true }),
  followUpDueAt: timestamp("follow_up_due_at", { withTimezone: true }),
  followedUpAt: timestamp("followed_up_at", { withTimezone: true }),
  followUpSkipReason: text("follow_up_skip_reason"),
  restoreTokenHash: text("restore_token_hash"),
  restoreExpiresAt: timestamp("restore_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("missed_orders_open_per_phone_day").on(t.tenantId, t.phoneKey, t.captureDay).where(sql`status = 'open'`),
  index("missed_orders_tenant_created").on(t.tenantId, t.createdAt),
  index("missed_orders_follow_up_due").on(t.tenantId, t.followUpDueAt).where(sql`followed_up_at IS NULL AND follow_up_skip_reason IS NULL`),
  uniqueIndex("missed_orders_restore_token").on(t.restoreTokenHash),
]);

export type MissedOrder = typeof missedOrders.$inferSelect;
