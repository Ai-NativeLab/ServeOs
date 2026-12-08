import { pgTable, pgEnum, uuid, text, timestamp, integer, jsonb, boolean, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";

export const webhookEndpointStatusEnum = pgEnum("webhook_endpoint_status", ["active", "disabled"]);
export const webhookDeliveryStatusEnum = pgEnum("webhook_delivery_status", ["pending", "sending", "succeeded", "failed", "dead"]);

/**
 * A tenant's registered receiver. All four webhook tables are tenant data
 * under FORCE RLS (hand-appended to the migration). The signing secret is
 * stored AES-256-GCM encrypted (`secret.ts`) because it must be recoverable to
 * sign; it is shown to the owner once, at creation.
 */
export const webhookEndpoints = pgTable("webhook_endpoints", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  description: text("description"),
  events: text("events").array().notNull(),
  secretCiphertext: text("secret_ciphertext").notNull(),
  status: webhookEndpointStatusEnum("status").notNull().default("active"),
  disabledReason: text("disabled_reason"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  /**
   * Customer contact fields (name, phone, email, delivery address) are
   * stripped from this endpoint's order payloads unless the owner opted in.
   */
  includeCustomerContact: boolean("include_customer_contact").notNull().default(false),
  /** Set while most recent deliveries are slow (see dispatch.ts): the start of the slow spell. */
  slowSince: timestamp("slow_since", { withTimezone: true }),
  /** While slow, the endpoint is not claimed again before this instant. */
  throttledUntil: timestamp("throttled_until", { withTimezone: true }),
  createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("webhook_endpoints_tenant").on(t.tenantId)]);

/** The outbox: one row per event, written in the domain transaction. */
export const webhookEvents = pgTable("webhook_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  /** Set when the retention sweep emptied `payload` (30 days); such an event is never sent again. */
  payloadPurgedAt: timestamp("payload_purged_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("webhook_events_tenant_created").on(t.tenantId, t.createdAt)]);

/** One per (event, endpoint): the unit of retry. */
export const webhookDeliveries = pgTable("webhook_deliveries", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  endpointId: uuid("endpoint_id").notNull().references(() => webhookEndpoints.id, { onDelete: "cascade" }),
  eventId: uuid("event_id").notNull().references(() => webhookEvents.id, { onDelete: "cascade" }),
  status: webhookDeliveryStatusEnum("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  lastStatusCode: integer("last_status_code"),
  lastError: text("last_error"),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  succeededAt: timestamp("succeeded_at", { withTimezone: true }),
  isTest: boolean("is_test").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("webhook_deliveries_due").on(t.status, t.nextAttemptAt),
  index("webhook_deliveries_endpoint_created").on(t.endpointId, t.createdAt),
]);

/** The delivery log: every attempt with its response code. Never the response body. */
export const webhookDeliveryAttempts = pgTable("webhook_delivery_attempts", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  deliveryId: uuid("delivery_id").notNull().references(() => webhookDeliveries.id, { onDelete: "cascade" }),
  attemptNumber: integer("attempt_number").notNull(),
  statusCode: integer("status_code"),
  error: text("error"),
  durationMs: integer("duration_ms").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("webhook_delivery_attempts_delivery").on(t.deliveryId)]);

export type WebhookEndpoint = typeof webhookEndpoints.$inferSelect;
export type WebhookDelivery = typeof webhookDeliveries.$inferSelect;
export type WebhookDeliveryAttempt = typeof webhookDeliveryAttempts.$inferSelect;
export type WebhookEventRow = typeof webhookEvents.$inferSelect;
