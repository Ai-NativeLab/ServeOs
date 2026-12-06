import { pgTable, uuid, text, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";

/**
 * One browser's Web Push subscription — per staff user AND per device: the
 * same person on a phone and a laptop holds two rows. The endpoint is the
 * push service's own identifier for that browser install, so (tenant, endpoint)
 * is the unique key: re-subscribing the same browser replaces its row instead
 * of stacking. Tenant-scoped rather than global on purpose — a global key would
 * collide with a row RLS hides from the writer, and surface as an error.
 *
 * `p256dh` and `auth` are the browser's public encryption key and shared
 * secret. They let the server ENCRYPT to that one browser; they authorize
 * nothing else, and the endpoint only accepts messages signed with our VAPID
 * private key.
 */
export const pushSubscriptions = pgTable("push_subscriptions", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("push_subscriptions_tenant_endpoint").on(t.tenantId, t.endpoint),
  index("push_subscriptions_tenant_user").on(t.tenantId, t.userId),
]);

export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
