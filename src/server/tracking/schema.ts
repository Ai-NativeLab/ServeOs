import { pgTable, uuid, text, timestamp, pgEnum, uniqueIndex, index, boolean, integer, jsonb } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { orders } from "@/server/ordering/schema";

/** When the server-side purchase event is sent: as the order is placed, or
 *  once it reaches `completed` (cash-on-delivery stores). */
export const trackingPurchaseTriggerEnum = pgEnum("tracking_purchase_trigger", ["placed", "completed"]);

/**
 * One row per tenant: the advertising and analytics tags its storefront loads.
 *
 * The two `*_cipher` columns hold AES-256-GCM ciphertext (see `./secret-box`)
 * and are WRITE-ONLY through `./settings`: no read path returns them, the
 * dashboard sees `has…` booleans. Pixel ids are not secret — they are printed
 * into every storefront page — but they are validated to strict patterns on
 * save and again before they reach the browser (`./ids`).
 */
export const trackingSettings = pgTable("tracking_settings", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  metaPixelId: text("meta_pixel_id"),
  metaCapiTokenCipher: text("meta_capi_token_cipher"),
  /** Meta Events Manager "Test events" code. Sent with every server event
   *  while set; the owner clears it when testing is done. */
  metaTestEventCode: text("meta_test_event_code"),
  tiktokPixelId: text("tiktok_pixel_id"),
  tiktokEventsTokenCipher: text("tiktok_events_token_cipher"),
  snapPixelId: text("snap_pixel_id"),
  ga4MeasurementId: text("ga4_measurement_id"),
  purchaseTrigger: trackingPurchaseTriggerEnum("purchase_trigger").notNull().default("placed"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("tracking_settings_tenant").on(t.tenantId)]);

export type TrackingSettingsRow = typeof trackingSettings.$inferSelect;
export type TrackingPurchaseTrigger = (typeof trackingPurchaseTriggerEnum.enumValues)[number];

/**
 * Where a web order came from (G1, D11). A table rather than columns on
 * `orders`: only web orders have it, so POS rows and the till's sync path keep
 * their shape; fifteen text columns do not widen the hottest table; and it can
 * be purged on its own schedule. One row per web order (a `direct` row when the
 * shopper brought nothing), so "direct" is filterable like any other source.
 *
 * Every text value is sanitised and length-bound before it gets here
 * (`@/lib/tracking/attribution`). The relay context — client IP, user agent,
 * `_fbp`, `_ttp`, page URL — is stored ONLY when the shopper accepted
 * advertising consent (D13): the `completed` trigger needs it days later, and
 * without consent there is nothing to keep. The dashboard never shows it.
 */
export const orderAttribution = pgTable("order_attribution", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  source: text("source").notNull(),
  utmSource: text("utm_source"),
  utmMedium: text("utm_medium"),
  utmCampaign: text("utm_campaign"),
  utmTerm: text("utm_term"),
  utmContent: text("utm_content"),
  fbclid: text("fbclid"),
  ttclid: text("ttclid"),
  gclid: text("gclid"),
  referrer: text("referrer"),
  landingPath: text("landing_path"),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }),
  adConsent: boolean("ad_consent").notNull().default(false),
  /** The first-party visitor id (`@/lib/tracking/visitor`): kept with or
   *  without consent, never sent to a vendor. */
  visitorId: uuid("visitor_id"),
  clientIp: text("client_ip"),
  userAgent: text("user_agent"),
  fbp: text("fbp"),
  ttp: text("ttp"),
  eventSourceUrl: text("event_source_url"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("order_attribution_order").on(t.orderId),
  index("order_attribution_tenant_source").on(t.tenantId, t.source),
]);

export type OrderAttributionRow = typeof orderAttribution.$inferSelect;

export const trackingRelayProviderEnum = pgEnum("tracking_relay_provider", ["meta", "tiktok"]);
/** `failed` = will be retried; `abandoned` = stopped for good (an error the
 *  vendor will repeat, or the retry budget spent); `skipped` = the owner
 *  switched the vendor off. Sent, abandoned and skipped rows are purged after
 *  the retention period (`./retention`). */
export const trackingOutboxStatusEnum = pgEnum("tracking_outbox_status", ["queued", "sent", "failed", "skipped", "abandoned"]);

/**
 * Server-side purchase events awaiting delivery to Meta / TikTok (G1, D8).
 * Enqueued on the order's own transaction, drained after the response and by
 * the daily cron — the `whatsapp_status_queue` discipline.
 *
 * `payload` holds the event exactly as `./relay` built it: order values and
 * HASHED identifiers only (plus IP, user agent and click/browser ids, which
 * the vendors require unhashed). Never a token: credentials are decrypted at
 * send time. Unique (tenant, provider, event id): a purchase is relayed at
 * most once per vendor.
 */
export const trackingEventOutbox = pgTable("tracking_event_outbox", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  provider: trackingRelayProviderEnum("provider").notNull(),
  eventName: text("event_name").notNull(),
  eventId: text("event_id").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  status: trackingOutboxStatusEnum("status").notNull().default("queued"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  /** Status code and a short vendor message; never a token. */
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("tracking_event_outbox_event").on(t.tenantId, t.provider, t.eventId),
  index("tracking_event_outbox_claim").on(t.status, t.nextAttemptAt),
]);

export type TrackingEventOutboxRow = typeof trackingEventOutbox.$inferSelect;
export type TrackingRelayProviderName = (typeof trackingRelayProviderEnum.enumValues)[number];
