import { pgTable, uuid, text, timestamp, numeric, integer, jsonb, pgEnum, uniqueIndex, boolean, type AnyPgColumn } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";

export type PlanLimits = {
  branches: number;
  staff: number;
  products: number;
  whatsapp_numbers: number;
  orders_per_month: number;
  messages_per_month: number;
};
export type PlanFeatures = {
  whatsapp: boolean;
  custom_domain: boolean;
  custom_theme: boolean;
  reservations: boolean;
  advanced_analytics: boolean;
  online_ordering: boolean;
};

export const plans = pgTable("plans", {
  id: uuid("id").defaultRandom().primaryKey(),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  priceMonthly: numeric("price_monthly").notNull().default("0"),
  currency: text("currency").notNull().default("EGP"),
  isActive: text("is_active").notNull().default("true"),
  limits: jsonb("limits").$type<PlanLimits>().notNull(),
  features: jsonb("features").$type<PlanFeatures>().notNull(),
  // lemonSqueezyVariantId is gone. It was never written or read anywhere —
  // no client, no webhook route, no checkout — so it advertised a card
  // integration the product does not have, on a plan table whose real
  // subscription path is the manual invoice + proof + admin verification
  // flow in dashboard/settings/billing. Billing stays manual by decision;
  // the column can come back with the integration that needs it, named for
  // whichever provider that turns out to be.
});

/**
 * A plan's monthly list price in ONE currency. `plans.price_monthly` /
 * `plans.currency` stay as the base (EGP) price — the pricing page, plan
 * ordering and `isFreePrice` read them — and this table is what an invoice is
 * priced from, keyed by the tenant's own currency, so a Saudi tenant is
 * invoiced in SAR instead of being handed an EGP figure.
 *
 * Control table like `plans` (no tenant_id, no RLS): prices are platform data.
 */
export const planPrices = pgTable("plan_prices", {
  id: uuid("id").defaultRandom().primaryKey(),
  planId: uuid("plan_id").notNull().references(() => plans.id, { onDelete: "cascade" }),
  currency: text("currency").notNull(),
  priceMonthly: numeric("price_monthly").notNull(),
  // A price nobody has confirmed (the SAR figures converted from EGP). A tenant
  // whose currency price is provisional cannot raise an invoice for itself; it
  // is sent to the enquiry path until the owner confirms the price.
  provisional: boolean("provisional").notNull().default(false),
}, (t) => [
  uniqueIndex("plan_prices_plan_currency").on(t.planId, t.currency),
]);

export const subscriptionStatus = pgEnum("subscription_status", [
  "trialing",
  "active",
  "past_due",
  "suspended",
  "canceled",
]);

export const subscriptions = pgTable("subscriptions", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  planId: uuid("plan_id").notNull().references(() => plans.id),
  status: subscriptionStatus("status").notNull().default("trialing"),
  trialEndsAt: timestamp("trial_ends_at", { withTimezone: true }),
  currentPeriodStart: timestamp("current_period_start", { withTimezone: true }),
  currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
  provider: text("provider").notNull().default("manual"),
  providerSubscriptionId: text("provider_subscription_id"),
  providerCustomerId: text("provider_customer_id"),
  // Length of the paid term the current period was bought on (1/3/6/12). 1 for
  // every subscription that predates billing terms.
  termMonths: integer("term_months").notNull().default(1),
  // Where the overdue clock restarts after a payment proof was rejected: the
  // time a proof spent awaiting verification is not counted against the tenant.
  // Null means "count from the end of the period". Cleared on activation.
  dunningAnchorAt: timestamp("dunning_anchor_at", { withTimezone: true }),
  // A paid-for DOWNGRADE waiting for the current paid period to end. Applied by
  // the lifecycle job (and honoured at read time by entitlements).
  pendingPlanId: uuid("pending_plan_id").references((): AnyPgColumn => plans.id),
  pendingTermMonths: integer("pending_term_months"),
  pendingPeriodEnd: timestamp("pending_period_end", { withTimezone: true }),
  // When the subscription began. Platform MRR-over-time needs a start date, and
  // every other table records one; this column was missing, so the admin
  // overview's trend query referenced a column that did not exist.
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const usageCounters = pgTable("usage_counters", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  metric: text("metric").notNull(), // "orders" | "messages"
  periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
  count: integer("count").notNull().default(0),
  // Highest usage alert already raised for this period (0 none, 1 approaching,
  // 2 cap reached, 3 grace band used up) — the merchant is told once per level.
  alertLevel: integer("alert_level").notNull().default(0),
}, (t) => [
  // One row per tenant, metric and month: what makes the increment a single
  // atomic upsert instead of a read-then-write that loses concurrent orders.
  uniqueIndex("usage_counters_tenant_metric_period").on(t.tenantId, t.metric, t.periodStart),
]);

/**
 * What the lifecycle job has already told a tenant, one row per (subscription,
 * kind, period). The row is inserted in the SAME transaction as the status
 * change and the outbox email, and the unique index is the idempotency key: a
 * second run — late, duplicated or concurrent — finds the row and sends nothing,
 * and a crash rolls back row, status and email together so nothing is lost.
 */
export const subscriptionNotices = pgTable("subscription_notices", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  subscriptionId: uuid("subscription_id").notNull().references(() => subscriptions.id, { onDelete: "cascade" }),
  // "trial_3d" | "trial_1d" | "renewal_7d" | "renewal_1d" | "trial_ended" | "payment_overdue" | "suspended"
  kind: text("kind").notNull(),
  // The period the notice is about: the ISO instant of its end date.
  periodKey: text("period_key").notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("subscription_notices_once").on(t.subscriptionId, t.kind, t.periodKey),
]);

export type Plan = typeof plans.$inferSelect;
export type PlanPrice = typeof planPrices.$inferSelect;
export type Subscription = typeof subscriptions.$inferSelect;
