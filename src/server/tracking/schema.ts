import { pgTable, uuid, text, timestamp, pgEnum, uniqueIndex } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";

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
  gtmContainerId: text("gtm_container_id"),
  purchaseTrigger: trackingPurchaseTriggerEnum("purchase_trigger").notNull().default("placed"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("tracking_settings_tenant").on(t.tenantId)]);

export type TrackingSettingsRow = typeof trackingSettings.$inferSelect;
export type TrackingPurchaseTrigger = (typeof trackingPurchaseTriggerEnum.enumValues)[number];
