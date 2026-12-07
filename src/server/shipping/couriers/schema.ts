import { sql } from "drizzle-orm";
import { pgTable, pgEnum, uuid, text, timestamp, boolean, jsonb, numeric, uniqueIndex, index } from "drizzle-orm/pg-core";
import { orders } from "@/server/ordering/schema";
import { tenants } from "@/server/tenancy/schema";
import { COURIER_CODES, type Milestone } from "./types";
import type { CourierAccountSettings } from "./registry";

export const courierCodeEnum = pgEnum("courier_code", COURIER_CODES);

/**
 * A merchant's own courier account (S6, D2). FORCE RLS.
 *
 * `credentials_ciphertext` is AES-256-GCM under COURIER_CREDENTIALS_KEY with the
 * tenant and courier as additional data (./crypto). It is WRITE-ONLY: no
 * service returns it, and nothing outside ./accounts decrypts it. The settings
 * screen shows `credentials_hint` (last four characters) and nothing else.
 * Disconnecting deletes the row — the ciphertext is gone, not flagged.
 */
export const courierAccounts = pgTable("courier_accounts", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  courier: courierCodeEnum("courier").notNull(),
  environment: text("environment").$type<"production" | "sandbox">().notNull().default("production"),
  credentialsCiphertext: text("credentials_ciphertext").notNull(),
  credentialsHint: text("credentials_hint").notNull(),
  /** Non-secret per-courier settings (J&T sender block and parcel weight). */
  settings: jsonb("settings").$type<CourierAccountSettings>().notNull().default({}),
  /** Random, unique per connection: the last path segment of this account's webhook URL. */
  endpointKey: text("endpoint_key").notNull(),
  lastTestedAt: timestamp("last_tested_at", { withTimezone: true }),
  lastTestOk: boolean("last_test_ok"),
  connectedByUserId: uuid("connected_by_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("courier_accounts_tenant_courier").on(t.tenantId, t.courier),
  uniqueIndex("courier_accounts_endpoint_key").on(t.endpointKey),
]);

/**
 * Webhook routing: endpoint key → tenant. NO RLS, deliberately, like
 * `whatsapp_accounts`: a courier's webhook arrives with no tenant context, and
 * the route must find the tenant before it can enter `withTenant`. The tenant
 * is therefore resolved from the merchant's courier account — never from a
 * value in the request body. It holds no secret: the token (Bosta, fake) is
 * derived from the key with a server secret, and J&T's digest needs the
 * account's private key, which stays encrypted in the RLS table.
 */
export const courierWebhookEndpoints = pgTable("courier_webhook_endpoints", {
  endpointKey: text("endpoint_key").primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  courier: courierCodeEnum("courier").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** `pending`: reserved before the courier is called (review item 5) — no tracking yet. */
export type ShipmentState = "pending" | "active" | "cancelled";

/**
 * An order handed to a courier (S6, D3). FORCE RLS. At most one OPEN
 * (`pending` or `active`) shipment per order; a cancelled one stays as history.
 *
 * A `pending` row is written BEFORE the courier is called, carrying the
 * `client_reference` the courier stores (Bosta `businessReference`, J&T
 * `txlogisticId`). If the function dies between the courier's create call and
 * the commit, the worker finds the booking by that reference and cancels it
 * (`reconcilePendingShipments`). Its courier id and tracking number are null
 * until the courier answers.
 *
 * `courier_status` / `courier_status_text` are the courier's own code and
 * words, verbatim — what the dashboard shows when `milestone` is null (a status
 * the provider's documented mapping does not cover is never guessed).
 * `courier_status_at` is the time of the newest event applied: an older event
 * is stored in `shipment_events` but changes nothing here.
 */
export const shipments = pgTable("shipments", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  courierAccountId: uuid("courier_account_id").references(() => courierAccounts.id, { onDelete: "set null" }),
  courier: courierCodeEnum("courier").notNull(),
  courierShipmentId: text("courier_shipment_id"),
  trackingNumber: text("tracking_number"),
  /** Our reference stored at the courier, so a booking whose answer was lost can be found. */
  clientReference: text("client_reference"),
  trackingUrl: text("tracking_url"),
  /** Cash the courier collects on delivery: the order's server total when unpaid, "0.00" when prepaid. */
  codAmount: numeric("cod_amount").notNull(),
  /** Null until the parcel is delivered (true) or returned (false). */
  codCollected: boolean("cod_collected"),
  courierStatus: text("courier_status"),
  courierStatusText: text("courier_status_text"),
  courierStatusAt: timestamp("courier_status_at", { withTimezone: true }),
  milestone: text("milestone").$type<Milestone>(),
  state: text("state").$type<ShipmentState>().notNull().default("active"),
  pickedUpAt: timestamp("picked_up_at", { withTimezone: true }),
  outForDeliveryAt: timestamp("out_for_delivery_at", { withTimezone: true }),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  returnedAt: timestamp("returned_at", { withTimezone: true }),
  /** Customer messages already sent, milestone → ISO time; each is sent once. */
  notified: jsonb("notified").$type<Record<string, string>>().notNull().default({}),
  lastPolledAt: timestamp("last_polled_at", { withTimezone: true }),
  createdByUserId: uuid("created_by_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("shipments_one_open_per_order").on(t.orderId).where(sql`state in ('pending', 'active')`),
  uniqueIndex("shipments_tenant_courier_tracking").on(t.tenantId, t.courier, t.trackingNumber),
  index("shipments_tenant_order").on(t.tenantId, t.orderId),
  index("shipments_active_poll").on(t.state, t.courierStatusAt),
]);

/**
 * Every courier event as received — webhook or poll — raw. FORCE RLS. Unique
 * per (tenant, courier, dedupe key): a redelivered webhook inserts nothing.
 * `shipment_id` is null for an event about a tracking number this tenant does
 * not own; it is kept (for support) and applies to nothing.
 */
export const shipmentEvents = pgTable("shipment_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  shipmentId: uuid("shipment_id").references(() => shipments.id, { onDelete: "cascade" }),
  courier: courierCodeEnum("courier").notNull(),
  source: text("source").$type<"webhook" | "poll" | "api">().notNull(),
  dedupeKey: text("dedupe_key").notNull(),
  trackingNumber: text("tracking_number").notNull(),
  courierStatus: text("courier_status").notNull(),
  courierStatusText: text("courier_status_text"),
  milestone: text("milestone").$type<Milestone>(),
  raw: jsonb("raw").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  applied: boolean("applied").notNull().default(false),
}, (t) => [
  uniqueIndex("shipment_events_dedupe").on(t.tenantId, t.courier, t.dedupeKey),
  index("shipment_events_shipment").on(t.shipmentId, t.occurredAt),
]);

export type CourierAccount = typeof courierAccounts.$inferSelect;
export type Shipment = typeof shipments.$inferSelect;
export type ShipmentEvent = typeof shipmentEvents.$inferSelect;
