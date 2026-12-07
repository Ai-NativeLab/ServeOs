import { pgTable, uuid, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";

/**
 * Numbers a store refuses shopper orders from (G6, #236). One row per
 * normalised phone key per store; unblocking deletes the row. FORCE RLS.
 * See docs/moai/specs/2026-12-08-order-protection-design.md §3.
 */
export const blockedPhones = pgTable("blocked_phones", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /** `phoneKey()` — one number however it was typed. */
  phoneKey: text("phone_key").notNull(),
  /** The normalised number, for display. */
  phone: text("phone").notNull(),
  note: text("note"),
  blockedByUserId: uuid("blocked_by_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("blocked_phones_tenant_phone_key").on(t.tenantId, t.phoneKey)]);

export type BlockedPhone = typeof blockedPhones.$inferSelect;
