import { pgTable, uuid, text, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";

/**
 * One browser's Web Push subscription — per staff user AND per device: the
 * same person on a phone and a laptop holds two rows.
 *
 * THE ENDPOINT IS UNIQUE ACROSS ALL TENANTS. Every tenant's dashboard is
 * served from one origin, so a browser has exactly one push endpoint no matter
 * which tenant is signed in. A per-tenant key would let tenant X's row survive
 * a tenant-Y sign-in on the same browser, and X's orders would be pushed to
 * Y's staff. One endpoint, one row: subscribing replaces whatever was there.
 *
 * That replacement has to reach a row in ANOTHER tenant, which the usual
 * isolation policy hides. The table's policy therefore has a second, narrow
 * way in (drizzle/0057): a transaction that sets `app.push_endpoint` may see
 * and delete/take over the ONE row with exactly that endpoint. The endpoint is
 * an unguessable URL known only to the browser it belongs to and to us, so
 * presenting it is proof of holding the device. WITH CHECK still pins every
 * written row to the caller's own tenant.
 *
 * `sessionHash` is SHA-256 of the session token that subscribed, so sign-out
 * can remove this device's row without the browser's help. A hash, not the
 * token: this table must not become a second place to steal sessions from.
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
  sessionHash: text("session_hash"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("push_subscriptions_endpoint").on(t.endpoint),
  index("push_subscriptions_tenant_user").on(t.tenantId, t.userId),
  index("push_subscriptions_session").on(t.sessionHash),
]);

export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
