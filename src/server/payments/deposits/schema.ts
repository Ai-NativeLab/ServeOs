import { pgTable, uuid, boolean, integer, numeric, timestamp, uniqueIndex, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";

/**
 * A store's deposit policy (#232). One row per tenant, FORCE RLS. No row — or
 * `enabled = false` — means no order ever takes a deposit and nothing about
 * checkout changes. Design: `docs/moai/specs/2026-12-08-deposits-payment-rules-design.md` §2.
 *
 * The policy is read at placement only: each order stores its own deposit
 * (`orders.deposit_amount`), so editing this never moves a placed order.
 */
export const depositPolicies = pgTable("deposit_policies", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  /** Whole percent of the order total taken up front, 1–99. */
  percent: integer("percent").notNull(),
  /** A deposit applies only from this order total (inclusive). Null = every order. */
  minOrderTotal: numeric("min_order_total"),
  appliesToPickup: boolean("applies_to_pickup").notNull().default(true),
  appliesToDelivery: boolean("applies_to_delivery").notNull().default(true),
  updatedByUserId: uuid("updated_by_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("deposit_policies_tenant").on(t.tenantId),
  check("deposit_policies_percent_range", sql`${t.percent} between 1 and 99`),
  check("deposit_policies_min_total_nonneg", sql`${t.minOrderTotal} is null or ${t.minOrderTotal} >= 0`),
]);

export type DepositPolicy = typeof depositPolicies.$inferSelect;
