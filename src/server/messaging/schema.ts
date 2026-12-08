import { pgTable, pgEnum, uuid, text, boolean, integer, timestamp, uniqueIndex, index, jsonb } from "drizzle-orm/pg-core";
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

export const marketingChannelEnum = pgEnum("marketing_channel", ["email", "whatsapp"]);
export const marketingConsentStatusEnum = pgEnum("marketing_consent_status", ["granted", "withdrawn"]);

/**
 * MARKETING consent (#229) — separate from, and never inferred from, an order's
 * transactional consent (`orders.whatsapp_opt_in`, `orders.customer_email`).
 * One row per store, channel and address: the address is the lower-cased email
 * or the WhatsApp id. Written only from the checkout's own unticked offers box,
 * with the exact wording shown and the time; a later grant refreshes the row,
 * and every grant and withdrawal is also an audit event, so the full history
 * lives in the audit chain. Campaigns send ONLY to `granted` rows, re-checked at
 * the moment of sending.
 */
export const marketingConsents = pgTable("marketing_consents", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  channel: marketingChannelEnum("channel").notNull(),
  address: text("address").notNull(),
  /** The order's phone as stored on `orders.customer_phone` — how segments and
   *  results find this customer's orders. */
  phone: text("phone").notNull(),
  customerId: uuid("customer_id"),
  /** The order the box was ticked on. */
  orderId: uuid("order_id"),
  status: marketingConsentStatusEnum("status").notNull().default("granted"),
  /** The exact sentence(s) the customer agreed to, as the server rendered them. */
  wording: text("wording").notNull(),
  /** The language(s) the wording was shown in, e.g. `en+ar`. */
  locale: text("locale").notNull(),
  /** Where it was given: `checkout`. */
  source: text("source").notNull(),
  grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
  withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
  /** email_link | whatsapp_stop */
  withdrawnVia: text("withdrawn_via"),
  /** The secret in this address's unsubscribe link: one click, no login. */
  unsubscribeToken: text("unsubscribe_token").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("marketing_consents_tenant_channel_address").on(t.tenantId, t.channel, t.address),
  uniqueIndex("marketing_consents_unsubscribe_token").on(t.unsubscribeToken),
  index("marketing_consents_tenant_phone").on(t.tenantId, t.phone),
]);

export type MarketingConsent = typeof marketingConsents.$inferSelect;
export type MarketingChannel = (typeof marketingChannelEnum.enumValues)[number];

export const campaignStatusEnum = pgEnum("marketing_campaign_status", ["draft", "scheduled", "sending", "completed", "cancelled"]);
export const campaignSendStatusEnum = pgEnum("marketing_send_status", ["queued", "sent", "skipped", "failed"]);

/**
 * One offer to one segment on one channel (#229). Email: a subject and a
 * plain-text body (rendered under a store header with an unsubscribe footer).
 * WhatsApp: an approved MARKETING template from the store's default number and
 * the values for its body variables. Written by an owner or manager; sent by
 * the five-minute worker through `marketing_sends`.
 */
export const marketingCampaigns = pgTable("marketing_campaigns", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  channel: marketingChannelEnum("channel").notNull(),
  /** A `Segment` (segments.ts), re-validated whenever it is read. */
  segment: jsonb("segment").$type<Record<string, unknown>>().notNull(),
  emailSubject: text("email_subject"),
  emailBody: text("email_body"),
  templateName: text("template_name"),
  templateLanguage: text("template_language"),
  templateParams: jsonb("template_params").$type<string[]>().notNull().default([]),
  status: campaignStatusEnum("status").notNull().default("draft"),
  scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
  recipientCount: integer("recipient_count"),
  createdByUserId: uuid("created_by_user_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
}, (t) => [index("marketing_campaigns_tenant_status").on(t.tenantId, t.status)]);

/**
 * THE CAMPAIGN OUTBOX — one row per recipient per campaign, and the record of
 * every send: sent (with the provider's id), skipped (with why: no_consent,
 * opted_out, quiet_hours never — those wait — frequency_cap, plan_limit,
 * template_unavailable, cancelled…) or failed (with the error). Consent,
 * opt-out, quiet hours, frequency cap and plan allowance are all re-checked
 * by the worker at the moment of sending, not when the row was queued.
 */
export const marketingSends = pgTable("marketing_sends", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  campaignId: uuid("campaign_id").notNull().references(() => marketingCampaigns.id, { onDelete: "cascade" }),
  channel: marketingChannelEnum("channel").notNull(),
  consentId: uuid("consent_id").notNull(),
  address: text("address").notNull(),
  /** The consent's phone, for attributing orders placed afterwards. */
  phone: text("phone").notNull(),
  status: campaignSendStatusEnum("status").notNull().default("queued"),
  skipReason: text("skip_reason"),
  providerMessageId: text("provider_message_id"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("marketing_sends_campaign_address").on(t.campaignId, t.address),
  index("marketing_sends_claim").on(t.status, t.nextAttemptAt),
  index("marketing_sends_cap").on(t.tenantId, t.channel, t.address, t.sentAt),
  index("marketing_sends_provider_id").on(t.providerMessageId),
]);

export type MarketingCampaign = typeof marketingCampaigns.$inferSelect;
export type MarketingSend = typeof marketingSends.$inferSelect;
export type CampaignStatus = (typeof campaignStatusEnum.enumValues)[number];
