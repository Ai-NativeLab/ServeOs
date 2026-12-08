import { pgTable, uuid, boolean, integer, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";

/**
 * A store's customer-messaging switches (#229). One row per tenant, created on
 * first save; a store with no row behaves exactly as before this table existed
 * — no order emails, no marketing box at checkout, no campaigns. See
 * docs/moai/specs/2026-12-09-customer-messaging-design.md.
 */
export const messagingSettings = pgTable("messaging_settings", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /** Transactional order emails (received / confirmed / ready / on its way /
   *  cancelled) to a customer who gave an address. */
  orderEmailsEnabled: boolean("order_emails_enabled").notNull().default(false),
  /** The marketing box at checkout and campaigns. */
  marketingEnabled: boolean("marketing_enabled").notNull().default(false),
  /** Marketing quiet hours in the store's time zone, [start, end) wrapping
   *  midnight when start > end. Default 21:00–09:00. */
  quietStartHour: integer("quiet_start_hour").notNull().default(21),
  quietEndHour: integer("quiet_end_hour").notNull().default(9),
  /** Marketing messages per recipient per channel per rolling 7 days. */
  frequencyCapPerWeek: integer("frequency_cap_per_week").notNull().default(2),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedByUserId: uuid("updated_by_user_id"),
}, (t) => [uniqueIndex("messaging_settings_tenant").on(t.tenantId)]);

export type MessagingSettingsRow = typeof messagingSettings.$inferSelect;
