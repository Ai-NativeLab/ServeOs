import { pgTable, uuid, text, timestamp, boolean, integer, pgEnum, uniqueIndex, index, jsonb } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { orders } from "@/server/ordering/schema";

export const whatsappAccountStatusEnum = pgEnum("whatsapp_account_status", ["active", "disconnected", "suspended"]);

/**
 * CONTROL-PLANE — intentionally NO RLS, like pos_devices. An inbound webhook
 * carries only a phone_number_id; the tenant must be resolved from this table
 * before withTenant can open. Writes still happen inside withTenant so the
 * audit insert has app.tenant_id set (Spec 4).
 *
 * tokenRef is a SECRET-MANAGER REFERENCE, never a token and never ciphertext.
 * This table has no RLS, so one unscoped query would otherwise expose every
 * tenant's Meta credentials at once.
 */
export const whatsappAccounts = pgTable("whatsapp_accounts", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  wabaId: text("waba_id").notNull(),
  phoneNumberId: text("phone_number_id").notNull(),
  displayPhoneNumber: text("display_phone_number").notNull(),
  tokenRef: text("token_ref").notNull(),
  status: whatsappAccountStatusEnum("status").notNull().default("active"),
  coexistence: boolean("coexistence").notNull().default(true),
  linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
  disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
  /** The tenant's chosen sender for PROACTIVE (template) messages when it has
   *  more than one number. With none flagged, the oldest active number is it. */
  isDefault: boolean("is_default").notNull().default(false),
  /** Set when this number's stored token could not be used (undecryptable after
   *  a key change, or missing). The number stays `active` — it still routes and
   *  still holds its plan slot — but the dashboard shows "needs reconnecting"
   *  instead of "connected", and reconnecting it clears this. */
  needsReconnectAt: timestamp("needs_reconnect_at", { withTimezone: true }),
}, (t) => [
  // PARTIAL unique: a churned number must be re-linkable by its next owner.
  // Verify the WHERE predicate survives generation (plan Task 1 Step 5).
  uniqueIndex("whatsapp_accounts_phone_active").on(t.phoneNumberId).where(sql`status = 'active'`),
  uniqueIndex("whatsapp_accounts_tenant_default").on(t.tenantId).where(sql`is_default`),
]);

export type WhatsappAccount = typeof whatsappAccounts.$inferSelect;
export type WhatsappAccountStatus = (typeof whatsappAccountStatusEnum.enumValues)[number];

export const whatsappDirectionEnum = pgEnum("whatsapp_direction", ["inbound", "outbound"]);

/** Inbound + outbound log. The unique providerMessageId is the replay guard. */
export const whatsappMessages = pgTable("whatsapp_messages", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  waId: text("wa_id").notNull(),
  direction: whatsappDirectionEnum("direction").notNull(),
  providerMessageId: text("provider_message_id").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>(),
  deliveryStatus: text("delivery_status"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("whatsapp_messages_provider_id").on(t.providerMessageId),
  index("whatsapp_messages_tenant_wa").on(t.tenantId, t.waId),
]);

export type WhatsappMessage = typeof whatsappMessages.$inferSelect;

export const whatsappStateEnum = pgEnum("whatsapp_conversation_state", [
  "idle", "branch", "categories", "products", "variant", "cart", "fulfillment", "contact", "confirm", "placed",
]);

/** A cart line holds SELECTION IDS ONLY — never a price. Prices are resolved
 *  fresh at every render and again at confirm, so a stale chat cannot quote a
 *  number placeOrder would not charge. */
export type CartLine = { productId: string; variantId?: string; quantity: number };

export const whatsappConversations = pgTable("whatsapp_conversations", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /** WHICH of the tenant's numbers this customer is talking to. A customer can
   *  message two numbers of the same store; each is its own conversation, and a
   *  reply inside the 24h window must leave from the number they wrote to.
   *  Null only on rows created before the column existed — the runner adopts
   *  such a row for the number that next receives a message from that customer. */
  accountId: uuid("account_id").references(() => whatsappAccounts.id, { onDelete: "set null" }),
  waId: text("wa_id").notNull(),
  branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
  state: whatsappStateEnum("state").notNull().default("idle"),
  /** Bumped on every transition. Interactive ids embed it so a tap on a
   *  superseded message can be rejected instead of acted on. */
  stateVersion: integer("state_version").notNull().default(0),
  cart: jsonb("cart").$type<CartLine[]>().notNull().default([]),
  pendingProductId: uuid("pending_product_id"),
  customerName: text("customer_name"),
  profileName: text("profile_name"),
  lastInboundAt: timestamp("last_inbound_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("whatsapp_conversations_tenant_account_wa").on(t.tenantId, t.accountId, t.waId),
  // Legacy rows (no number recorded) stay one per customer, as they always were.
  uniqueIndex("whatsapp_conversations_tenant_wa_legacy").on(t.tenantId, t.waId).where(sql`account_id IS NULL`),
]);

/** Idempotency for the place-order effect — the pos_order_receipts pattern. */
export const whatsappOrderReceipts = pgTable("whatsapp_order_receipts", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  conversationId: uuid("conversation_id").notNull().references(() => whatsappConversations.id, { onDelete: "cascade" }),
  confirmMessageId: text("confirm_message_id").notNull(),
  orderId: uuid("order_id").references(() => orders.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("whatsapp_order_receipts_conv_msg").on(t.conversationId, t.confirmMessageId)]);

export const cartHandoffTokens = pgTable("cart_handoff_tokens", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  token: text("token").notNull(),
  waId: text("wa_id").notNull(),
  branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
  cart: jsonb("cart").$type<CartLine[]>().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("cart_handoff_tokens_token").on(t.token)]);

export type WhatsappConversation = typeof whatsappConversations.$inferSelect;
export type ConversationState = (typeof whatsappStateEnum.enumValues)[number];
export type CartHandoffToken = typeof cartHandoffTokens.$inferSelect;

export const whatsappStatusQueueEnum = pgEnum("whatsapp_status_queue_status", ["queued", "sent", "skipped", "failed"]);

/**
 * Store-and-forward for proactive order-status messages (Phase 3, D7).
 * Enqueued on the transitionStatus tx; drained by the scheduled worker —
 * Spec 5's discipline with a customer (waId) recipient, which is why this
 * does not ride notification_outbox's tenant-user model.
 */
export const whatsappStatusQueue = pgTable("whatsapp_status_queue", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  waId: text("wa_id").notNull(),
  body: text("body").notNull(),
  /** The order status this row announces (confirmed | ready | out_for_delivery)
   *  — what selects the utility template outside the 24h window. Null on rows
   *  enqueued before the column existed; those can only go out as free text. */
  event: text("event"),
  status: whatsappStatusQueueEnum("status").notNull().default("queued"),
  /** template_required (outside the 24h window with no approved template) |
   *  account_unlinked | feature_unavailable */
  skipReason: text("skip_reason"),
  /** Set when the message left as an approved utility template rather than
   *  free text — the paid path, so it is recorded per message. */
  templateName: text("template_name"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  /** Why the last attempt failed. Never a token or a provider response body. */
  lastError: text("last_error"),
  /** Provider message id once sent — joins delivery callbacks back. */
  wamid: text("wamid"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
}, (t) => [index("whatsapp_status_queue_claim").on(t.status, t.nextAttemptAt)]);

export type WhatsappStatusQueueRow = typeof whatsappStatusQueue.$inferSelect;

/**
 * Per-account approval state of the utility templates that carry order-status
 * messages outside Meta's 24h window (#98). Templates belong to a WABA, are
 * reviewed by Meta, and can be paused or disabled at any time afterwards, so
 * this is ongoing state fed by `message_template_status_update` webhooks — not
 * a one-off flag. Only a row whose status is `approved` is ever sent.
 */
export const whatsappTemplates = pgTable("whatsapp_templates", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  accountId: uuid("account_id").notNull().references(() => whatsappAccounts.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** Meta's language-and-locale code, stored lower-case with underscores (en, en_us, ar). */
  language: text("language").notNull(),
  /** Meta's event, lower-cased: approved | pending | rejected | paused | disabled | … */
  status: text("status").notNull(),
  /** The status before the last change. Meta's UNARCHIVED event says only
   *  "restored to its previous status" without restating it, so we keep it. */
  previousStatus: text("previous_status"),
  metaTemplateId: text("meta_template_id"),
  /** Meta's category, lower-cased: marketing | utility | authentication. Only a
   *  `marketing` template may carry a campaign (#229). Null until synced. */
  category: text("category"),
  /** The BODY text with its {{n}} variables, for the campaign preview. */
  bodyText: text("body_text"),
  reason: text("reason"),
  /** When Meta says this status took effect (the webhook entry's own time, or
   *  the moment of a sync). An event older than this is ignored, which makes
   *  redelivered and out-of-order webhooks harmless. */
  statusAt: timestamp("status_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("whatsapp_templates_account_name_lang").on(t.accountId, t.name, t.language)]);

export type WhatsappTemplate = typeof whatsappTemplates.$inferSelect;

/**
 * The Meta business token for a connected number, ENCRYPTED (AES-256-GCM, key
 * in the deployment environment — see secrets.ts) and behind FORCE RLS.
 *
 * It lives here and not on `whatsapp_accounts` on purpose: that table is
 * control-plane with no RLS, so a single unscoped query there would hand over
 * every tenant's credential. `whatsapp_accounts.tokenRef` only ever holds the
 * reference `db://<accountId>`; the ciphertext is reachable solely inside
 * `withTenant(tenantId)` and is useless without the environment key.
 */
export const whatsappAccountSecrets = pgTable("whatsapp_account_secrets", {
  accountId: uuid("account_id").primaryKey().references(() => whatsappAccounts.id, { onDelete: "cascade" }),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  ciphertext: text("ciphertext").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A customer told this store to stop messaging them ("stop" / "إيقاف" sent to
 * one of its numbers). Per tenant and phone: it suppresses every PROACTIVE
 * message from that store to that number, whatever the order's own opt-in
 * says, until the customer sends "start" again. Replies inside a conversation
 * the customer is driving are not proactive and are unaffected.
 */
export const whatsappOptOuts = pgTable("whatsapp_opt_outs", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  waId: text("wa_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("whatsapp_opt_outs_tenant_wa").on(t.tenantId, t.waId)]);
