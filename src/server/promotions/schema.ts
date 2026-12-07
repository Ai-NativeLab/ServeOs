import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, integer, numeric, jsonb, pgEnum, boolean, uniqueIndex, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { orders, orderItems } from "@/server/ordering/schema";
import type { PromotionChannel, WeeklyWindow } from "@/lib/promotion-rules";

export const promotionTypeEnum = pgEnum("promotion_type", ["percentage", "fixed", "free_delivery", "buy_x_get_y", "quantity_tiers"]);

/** A quantity-offer tier as STORED (conversion spec §2). A `unit_price` tier
 *  is resolved to an amount off each unit when the rules load. */
export type StoredQuantityTier = { minQuantity: number; kind: "percent" | "unit_price"; value: string };
export const promotionStatusEnum = pgEnum("promotion_status", ["active", "paused"]);

/**
 * Coupons and automatic offers in one table (spec §1). `code` null = an
 * automatic offer. Codes are stored normalised (trimmed, upper-cased), which
 * is what makes them case-insensitive; the partial unique index keeps them
 * unique per tenant among the rows that are not deleted, so a deleted code can
 * be issued again.
 */
export const promotions = pgTable("promotions", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  nameEn: text("name_en").notNull(),
  nameAr: text("name_ar").notNull().default(""),
  code: text("code"),
  type: promotionTypeEnum("type").notNull(),
  value: numeric("value"),
  buyQuantity: integer("buy_quantity"),
  getQuantity: integer("get_quantity"),
  productIds: jsonb("product_ids").$type<string[]>().notNull().default([]),
  categoryIds: jsonb("category_ids").$type<string[]>().notNull().default([]),
  getProductIds: jsonb("get_product_ids").$type<string[]>().notNull().default([]),
  getCategoryIds: jsonb("get_category_ids").$type<string[]>().notNull().default([]),
  branchIds: jsonb("branch_ids").$type<string[]>().notNull().default([]),
  channels: jsonb("channels").$type<PromotionChannel[]>().notNull().default(["web", "whatsapp", "pos"]),
  minSubtotal: numeric("min_subtotal"),
  startsAt: timestamp("starts_at", { withTimezone: true }),
  endsAt: timestamp("ends_at", { withTimezone: true }),
  schedule: jsonb("schedule").$type<WeeklyWindow[]>(),
  /** `quantity_tiers` only (conversion spec §2): ascending by minQuantity. */
  tiers: jsonb("tiers").$type<StoredQuantityTier[]>(),
  usageLimit: integer("usage_limit"),
  perCustomerLimit: integer("per_customer_limit"),
  /** Every order this promotion applied to. Claimed atomically at placement
   *  (see `claimPromotionUse`); may exceed `usageLimit` only through an
   *  offline till's replay, which is never refused (spec §9). */
  usageCount: integer("usage_count").notNull().default(0),
  status: promotionStatusEnum("status").notNull().default("active"),
  /** A coupon a cashier may apply at the till without a manager's
   *  `pos:discount` authorisation (review #3). Off unless the merchant says so. */
  cashierMayApply: boolean("cashier_may_apply").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("promotions_tenant_code_live").on(t.tenantId, t.code).where(sql`${t.code} IS NOT NULL AND ${t.deletedAt} IS NULL`),
  index("promotions_tenant_live").on(t.tenantId, t.status),
]);

/**
 * One row per order × promotion that applied to it: the record of WHICH
 * promotion and code (spec §7) and the use counted against the limits.
 * `promotionId` is nullable: an offline till may replay a sale whose
 * promotion has since been deleted — the code and names it was sold under
 * are kept regardless.
 */
export const orderPromotions = pgTable("order_promotions", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  promotionId: uuid("promotion_id").references(() => promotions.id, { onDelete: "set null" }),
  code: text("code"),
  nameEn: text("name_en").notNull(),
  nameAr: text("name_ar").notNull().default(""),
  type: promotionTypeEnum("type").notNull(),
  /** Σ this promotion's amounts on the order's lines. */
  lineDiscount: numeric("line_discount").notNull().default("0"),
  /** The delivery fee this promotion waived (free delivery). */
  deliveryDiscount: numeric("delivery_discount").notNull().default("0"),
  /** Who the use counts against for a per-customer limit. */
  customerId: uuid("customer_id"),
  customerPhone: text("customer_phone"),
  /** True when an offline replay pushed the promotion past its limit. */
  overLimit: boolean("over_limit").notNull().default(false),
  /** Set when the order was cancelled or rejected before fulfilment and the use
   *  given back (`usage_count` decremented). A released row no longer counts
   *  toward a per-customer limit. Refunds never release. */
  releasedAt: timestamp("released_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("order_promotions_promotion").on(t.tenantId, t.promotionId),
  index("order_promotions_order").on(t.orderId),
]);

/** The amount per line per promotion (spec §5) — the allocation refunds,
 *  fiscal documents and reports read back. */
export const orderItemPromotions = pgTable("order_item_promotions", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  orderItemId: uuid("order_item_id").notNull().references(() => orderItems.id, { onDelete: "cascade" }),
  orderPromotionId: uuid("order_promotion_id").notNull().references(() => orderPromotions.id, { onDelete: "cascade" }),
  amount: numeric("amount").notNull(),
}, (t) => [
  index("order_item_promotions_order").on(t.orderId),
  index("order_item_promotions_item").on(t.orderItemId),
]);

/**
 * A use of a coupon HELD for an online till (review #1): the till asks for
 * one when the cashier applies a code, before taking payment, and the sale's
 * replay redeems it. An unredeemed, unexpired claim counts against
 * `usage_limit` exactly like a use, so a one-use code cannot be rung twice
 * while the first sale is still on its way through the event log. An expired
 * claim simply stops holding the use; redeeming it later is still honoured
 * (the customer has paid) and flagged if that pushes the count past the limit.
 */
export const promotionClaims = pgTable("promotion_claims", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  promotionId: uuid("promotion_id").notNull().references(() => promotions.id, { onDelete: "cascade" }),
  /** The till that holds it — only that device's sale can redeem it. */
  deviceId: uuid("device_id").notNull(),
  cashierUserId: uuid("cashier_user_id"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  redeemedOrderId: uuid("redeemed_order_id").references(() => orders.id, { onDelete: "set null" }),
  redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("promotion_claims_held").on(t.promotionId, t.expiresAt).where(sql`${t.redeemedAt} IS NULL`),
]);

export type Promotion = typeof promotions.$inferSelect;
export type NewPromotion = typeof promotions.$inferInsert;
export type OrderPromotion = typeof orderPromotions.$inferSelect;
export type OrderItemPromotion = typeof orderItemPromotions.$inferSelect;
export type PromotionClaim = typeof promotionClaims.$inferSelect;
