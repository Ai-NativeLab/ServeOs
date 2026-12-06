import { pgTable, uuid, text, timestamp, boolean, numeric, integer, pgEnum, uniqueIndex, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";

export const customerStatusEnum = pgEnum("customer_status", ["active", "disabled"]);

/**
 * Storefront customers — PER TENANT by owner decision C1 (2026-08-03): a Roma
 * account is not a Nobio account, so the same email may exist at both. Staff
 * live in `users`; the two populations never share a table or a session lane.
 */
export const customers = pgTable("customers", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  email: text("email").notNull(),
  phone: text("phone"),
  passwordHash: text("password_hash").notNull(),
  defaultAddressText: text("default_address_text"),
  // P4 trade accounts (decision T5): a flat per-order discount %, set by staff
  // — never self-service. Gated at use by the tenant's tradeAccounts capability.
  tradeApproved: boolean("trade_approved").notNull().default(false),
  tradeDiscountPercent: numeric("trade_discount_percent"),
  status: customerStatusEnum("status").notNull().default("active"),
  /**
   * R7: set when the customer proved control of the mailbox — by following a
   * verification link, or by completing a password reset (which arrives at the
   * same mailbox). Null means "not yet", never "blocked": an unverified
   * account signs in and orders exactly like a verified one.
   */
  emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
  /**
   * R7: PROOF OF THE HANDSET. Set only when a one-time code delivered TO THE
   * NUMBER ITSELF (WhatsApp) was entered. Cleared when the number changes.
   * Anything that needs to trust a phone number — a message sent to it, a
   * loyalty balance tied to it — reads this column and no other.
   */
  phoneVerifiedAt: timestamp("phone_verified_at", { withTimezone: true }),
  /**
   * R7: NOT proof of the handset. Set when the holder of an account with a
   * verified email entered a code that was sent to that email, saying "yes,
   * this is my number". It records the account holder's own confirmation and
   * nothing more: the code never touched the phone. Kept in its own column so
   * it can never be mistaken for `phoneVerifiedAt`. Cleared when the number
   * changes.
   */
  phoneConfirmedAt: timestamp("phone_confirmed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("customers_tenant_email").on(t.tenantId, t.email),
]);

/**
 * A separate session lane from staff (C4): own table, own cookie. Stores the
 * sha256 of the token, never the token — a database read cannot mint a login.
 */
export const customerSessions = pgTable("customer_sessions", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  customerId: uuid("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  userAgent: text("user_agent"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("customer_sessions_token").on(t.tokenHash),
  index("customer_sessions_customer").on(t.customerId),
]);

export const customerTokenPurposeEnum = pgEnum("customer_token_purpose", ["password_reset", "email_verification"]);

/**
 * Single-use, expiring links mailed to a customer (R7): password reset and
 * email verification. FORCE RLS like every customer table.
 *
 * The link carries `<id>.<secret>`. Only sha256(secret) is stored, and it is
 * compared in constant time after the row is found by its id — so neither a
 * database read nor a timing probe yields a usable link. `usedAt` makes a
 * token single-use; issuing a newer token of the same purpose retires the
 * older ones by stamping it — after the newer one's email was accepted for
 * delivery, never before. Request limits are counted from
 * `customer_rate_events`, not from these rows.
 */
export const customerTokens = pgTable("customer_tokens", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  customerId: uuid("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  purpose: customerTokenPurposeEnum("purpose").notNull(),
  tokenHash: text("token_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("customer_tokens_customer_purpose_created").on(t.customerId, t.purpose, t.createdAt),
]);

/**
 * One-time codes for confirming a customer's phone number (R7). FORCE RLS.
 *
 * `codeHash` is a salted scrypt hash (the password hasher): a six-digit code
 * has too little entropy for a bare digest to protect it against a database
 * read. `attempts` is the wrong-guess counter that locks a code after a few
 * tries; `destination` is the normalised number the code was issued for, so a
 * code cannot confirm a number the customer switched to afterwards; `channel`
 * is how it was delivered ("email" | "whatsapp"), which decides WHICH of the
 * customer's two phone columns a correct code sets.
 */
export const customerOtpCodes = pgTable("customer_otp_codes", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  customerId: uuid("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  channel: text("channel").notNull(),
  destination: text("destination").notNull(),
  codeHash: text("code_hash").notNull(),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("customer_otp_codes_customer_created").on(t.customerId, t.createdAt),
]);

/**
 * The ledger every customer-facing limit counts (R7): one row per attempt to
 * register, to send a verification email, a reset email or a phone code, and
 * per failed sign-in. FORCE RLS.
 *
 * A row is written when the attempt is ALLOWED, before anything is sent, and
 * is never removed when the send fails — a failing provider must not turn
 * into unlimited retries. `targetHash` is sha256 of the normalised email or
 * phone the attempt was aimed at, so limits hold per target ACROSS accounts
 * without this table becoming a second copy of anyone's address. `ip` is the
 * client address, kept only for the limit; the scheduled purge deletes rows
 * (and with them the addresses) once they are older than the longest window.
 */
export const customerRateEvents = pgTable("customer_rate_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  ip: text("ip"),
  targetHash: text("target_hash"),
  customerId: uuid("customer_id").references(() => customers.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("customer_rate_events_target").on(t.tenantId, t.kind, t.targetHash, t.createdAt),
  index("customer_rate_events_ip").on(t.tenantId, t.kind, t.ip, t.createdAt),
  index("customer_rate_events_customer").on(t.customerId, t.kind, t.createdAt),
]);

export type Customer = typeof customers.$inferSelect;
export type CustomerRateEvent = typeof customerRateEvents.$inferSelect;
export type CustomerToken = typeof customerTokens.$inferSelect;
export type CustomerTokenPurpose = (typeof customerTokenPurposeEnum.enumValues)[number];
export type CustomerOtpCode = typeof customerOtpCodes.$inferSelect;
export type CustomerSession = typeof customerSessions.$inferSelect;
