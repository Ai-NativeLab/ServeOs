import { pgTable, uuid, text, boolean, integer, numeric, jsonb, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { orders } from "@/server/ordering/schema";
import { users } from "@/server/auth/schema";

/**
 * Online payment through a merchant-owned gateway account (issue #49). The
 * design and every rule these tables serve: the 2026-12-07 addendum §A4 to
 * `docs/ailab/specs/2026-07-24-payments-gateway-and-reconciliation-design.md`.
 */

/**
 * One tenant's connection to its OWN gateway account. FORCE RLS.
 *
 * `credentialsCiphertext` is the only place the secret key, API key and HMAC
 * secret exist, sealed with AES-256-GCM and bound to this tenant
 * (`credentials.ts`). No reader of this row other than `openCredentials` ever
 * sees them, and no screen is ever sent this column.
 */
export const paymentGatewayConfigs = pgTable("payment_gateway_configs", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  mode: text("mode").notNull(), // "test" | "live"
  /** The account identity the gateway itself reports (Paymob `profile.id`), learned at connect time — never typed by the merchant. */
  merchantAccountId: text("merchant_account_id").notNull(),
  /** Public by Paymob's own definition (it goes into the checkout URL). */
  publicKey: text("public_key").notNull(),
  cardIntegrationId: text("card_integration_id"),
  walletIntegrationId: text("wallet_integration_id"),
  credentialsCiphertext: text("credentials_ciphertext").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  /** How long a card/wallet order may stay unpaid before it expires and its stock is released. */
  paymentWindowMinutes: integer("payment_window_minutes").notNull().default(30),
  lastTestedAt: timestamp("last_tested_at", { withTimezone: true }),
  lastTestOk: boolean("last_test_ok"),
  connectedByUserId: uuid("connected_by_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("payment_gateway_configs_tenant_provider").on(t.tenantId, t.provider),
]);

/**
 * CONTROL-PLANE ROUTING, NO RLS — the same pattern as `whatsapp_accounts`.
 * A webhook carries no tenant, and FORCE RLS hides every config row until the
 * tenant is known, so the account a callback claims is resolved here first.
 * Holds no secret. One gateway account may serve ONE tenant: the claimed
 * account id is not inside Paymob's signed string, so two tenants sharing an
 * account (and its HMAC secret) could otherwise be confused for each other.
 */
export const paymentGatewayAccounts = pgTable("payment_gateway_accounts", {
  id: uuid("id").defaultRandom().primaryKey(),
  provider: text("provider").notNull(),
  merchantAccountId: text("merchant_account_id").notNull(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /**
   * Set when the tenant disconnected. The row stays so a callback for a payment
   * that was already in progress still reaches the right tenant — stored and
   * alerted, never applied (there is no secret left to verify it with). A
   * disconnected row is removed when the account is connected again anywhere.
   */
  disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("payment_gateway_accounts_provider_account").on(t.provider, t.merchantAccountId),
  uniqueIndex("payment_gateway_accounts_tenant_provider").on(t.tenantId, t.provider),
]);

/**
 * One row per payment the shopper was sent to make (the first and every
 * retry). FORCE RLS. `order_payments` never holds an unconfirmed row, which is
 * why the attempt lives here: every existing Σ over tenders stays correct.
 */
export const paymentAttempts = pgTable("payment_attempts", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  method: text("method").notNull(), // "card" | "wallet"
  /**
   * The connection's mode when this attempt was created. A `test` attempt can
   * only exist for an owner preview (shoppers are never offered a test-mode
   * gateway), so only a `test` attempt may be paid by a not-live transaction.
   */
  mode: text("mode").notNull().default("live"), // "test" | "live"
  amount: numeric("amount").notNull(),
  amountMinor: integer("amount_minor").notNull(),
  currency: text("currency").notNull(),
  /** The gateway's order id: inside the signed callback string, so it is how a callback finds its order. */
  gatewayOrderId: text("gateway_order_id"),
  intentionId: text("intention_id"),
  /** The hosted checkout page for this attempt — reused while the attempt is still open, so two tabs share one payable session. */
  checkoutUrl: text("checkout_url"),
  /** When the gateway's own payment window for this attempt ends (the `expiration` we sent). Always before the order's `payment_due_at`. */
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  /**
   * PAYMENT PROCESSING ONLY. Paymob requires a billing email on every payment;
   * this is the address the shopper gave for that, kept so a retry can resend
   * it. It is sent to the merchant's own gateway account and nowhere else —
   * never marketing, never copied to `orders.customer_email` (whose own
   * contract is fiscal-only).
   */
  payerEmail: text("payer_email").notNull(),
  status: text("status").notNull().default("created"), // created | succeeded | failed | expired | start_failed
  processorTxnId: text("processor_txn_id"),
  failureReason: text("failure_reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("payment_attempts_provider_gateway_order").on(t.provider, t.gatewayOrderId),
  index("payment_attempts_order").on(t.orderId),
]);

/**
 * Every callback the gateway sent, verbatim, deduped. Append-only. FORCE RLS.
 * A row with `signatureValid = false` is evidence, never an instruction.
 */
export const paymentGatewayEvents = pgTable("payment_gateway_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  /** `<transaction id>:<signature>` — the same transaction in the same state is the same event. */
  eventKey: text("event_key").notNull(),
  processorTxnId: text("processor_txn_id"),
  gatewayOrderId: text("gateway_order_id"),
  orderId: uuid("order_id"),
  kind: text("kind").notNull(), // payment | reversal | child | invalid
  signatureValid: boolean("signature_valid").notNull(),
  /** applied | duplicate | ignored | failed_attempt | unverified | flagged:<code> */
  outcome: text("outcome"),
  /** How many times the payments worker asked the gateway to confirm an `unverified` event. */
  verificationAttempts: integer("verification_attempts").notNull().default(0),
  rawPayload: jsonb("raw_payload").notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("payment_gateway_events_key").on(t.tenantId, t.provider, t.eventKey),
  index("payment_gateway_events_order").on(t.orderId),
  index("payment_gateway_events_tenant_created").on(t.tenantId, t.createdAt),
]);

/**
 * A refund or void sent to the gateway. It is the reservation that stops two
 * concurrent refunds both reaching the gateway, and the durable record of one
 * whose outcome is unknown. FORCE RLS.
 */
export const gatewayRefundAttempts = pgTable("gateway_refund_attempts", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  clientRefundId: text("client_refund_id").notNull(),
  kind: text("kind").notNull(), // refund | void
  provider: text("provider").notNull(),
  amount: numeric("amount").notNull(),
  amountMinor: integer("amount_minor").notNull(),
  /** requested | confirmed | recorded | declined | unknown | released */
  status: text("status").notNull().default("requested"),
  /**
   * The validated request — kind, lines, reason, shift, who authorized it —
   * recorded verbatim once the gateway confirms. Recording reads THIS, never a
   * resubmitted body, so what was validated before the money moved is what is
   * written after.
   */
  request: jsonb("request"),
  /** An owner settled an `unknown` attempt by hand after checking the gateway. */
  resolvedByUserId: uuid("resolved_by_user_id").references(() => users.id, { onDelete: "set null" }),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  processorTxnId: text("processor_txn_id"),
  refundId: uuid("refund_id"),
  failureReason: text("failure_reason"),
  requestedByUserId: uuid("requested_by_user_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("gateway_refund_attempts_order_client").on(t.orderId, t.clientRefundId),
]);

export type PaymentGatewayConfig = typeof paymentGatewayConfigs.$inferSelect;
export type PaymentAttempt = typeof paymentAttempts.$inferSelect;
export type PaymentGatewayEvent = typeof paymentGatewayEvents.$inferSelect;
export type GatewayRefundAttempt = typeof gatewayRefundAttempts.$inferSelect;
