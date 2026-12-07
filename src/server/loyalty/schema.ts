import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, integer, numeric, boolean, pgEnum, uniqueIndex, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";

export const loyaltyCurrencyEnum = pgEnum("loyalty_currency", ["credit", "points"]);
export const loyaltyEntryTypeEnum = pgEnum("loyalty_entry_type", [
  "issue", "earn", "redeem", "return", "reverse", "expire", "adjust",
]);

/**
 * A tenant's programme (spec §1). No row = both programmes off, which is the
 * default for every tenant: nothing in ordering, the till, refunds or fiscal
 * behaves differently until the merchant switches one on.
 */
export const loyaltyPrograms = pgTable("loyalty_programs", {
  tenantId: uuid("tenant_id").primaryKey().references(() => tenants.id, { onDelete: "cascade" }),
  creditEnabled: boolean("credit_enabled").notNull().default(false),
  pointsEnabled: boolean("points_enabled").notNull().default(false),
  earnPoints: integer("earn_points").notNull().default(1),
  earnPerAmount: numeric("earn_per_amount").notNull().default("10.00"),
  pointValue: numeric("point_value").notNull().default("0.10"),
  minRedeemPoints: integer("min_redeem_points").notNull().default(100),
  maxRedeemPercent: integer("max_redeem_percent").notNull().default(50),
  expiryMonths: integer("expiry_months").notNull().default(12),
  /** Review #3: a till may spend a balance at all. */
  tillSpendEnabled: boolean("till_spend_enabled").notNull().default(true),
  /** Review #3: the per-sale cap when the customer cannot get a code (no WhatsApp sender). */
  tillSpendLimit: numeric("till_spend_limit").notNull().default("100.00"),
  updatedByUserId: uuid("updated_by_user_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One wallet per tenant per HANDSET (spec §2): `phoneKey` is `phoneKey()` of
 * the number, the same key the customer directory groups guests by. The row
 * holds no balance — it is the unit every spend locks (`FOR UPDATE`), so two
 * checkouts racing for one balance serialise here.
 */
export const loyaltyWallets = pgTable("loyalty_wallets", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  phoneKey: text("phone_key").notNull(),
  /** The number as it was first seen, for display. */
  phone: text("phone").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("loyalty_wallets_tenant_phone").on(t.tenantId, t.phoneKey),
]);

/**
 * THE balance: append-only (a trigger refuses UPDATE). A wallet's balance in
 * one currency is Σ `amount` over its entries, minus what tills hold
 * (`loyalty_claims`). Credit amounts are money (2 dp); points are whole.
 * `orderId` / `refundId` are bare uuids, like `refunds.shift_id`: the ledger
 * outlives nothing it cites, and a FK would only add a delete-order hazard.
 */
export const loyaltyLedger = pgTable("loyalty_ledger", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  walletId: uuid("wallet_id").notNull().references(() => loyaltyWallets.id, { onDelete: "cascade" }),
  currency: loyaltyCurrencyEnum("currency").notNull(),
  entryType: loyaltyEntryTypeEnum("entry_type").notNull(),
  amount: numeric("amount").notNull(),
  /** Points entries that pay or give back money: what they were worth. */
  valueAmount: numeric("value_amount"),
  /** Positive points entries: when the lot stops being spendable. */
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  /** An `expire` entry: the lot it expired. */
  sourceEntryId: uuid("source_entry_id"),
  orderId: uuid("order_id"),
  refundId: uuid("refund_id"),
  claimId: uuid("claim_id"),
  actorUserId: uuid("actor_user_id"),
  reason: text("reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("loyalty_ledger_wallet").on(t.walletId, t.currency, t.createdAt),
  index("loyalty_ledger_tenant_created").on(t.tenantId, t.createdAt),
  index("loyalty_ledger_order").on(t.orderId),
  uniqueIndex("loyalty_ledger_order_earn").on(t.orderId, t.currency).where(sql`${t.entryType} = 'earn'`),
  uniqueIndex("loyalty_ledger_order_redeem").on(t.orderId, t.currency).where(sql`${t.entryType} = 'redeem'`),
  uniqueIndex("loyalty_ledger_refund").on(t.refundId, t.currency, t.entryType).where(sql`${t.refundId} IS NOT NULL`),
]);

/**
 * A till's hold on a balance (spec §6): taken online before the sale, it
 * counts against the balance until the sale redeems it or the till releases
 * it. No time limit — an outage between claim and sync must never let the
 * same money be spent twice.
 */
export const loyaltyClaims = pgTable("loyalty_claims", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  walletId: uuid("wallet_id").notNull().references(() => loyaltyWallets.id, { onDelete: "cascade" }),
  deviceId: uuid("device_id").notNull(),
  cashierUserId: uuid("cashier_user_id"),
  creditAmount: numeric("credit_amount").notNull().default("0"),
  points: integer("points").notNull().default(0),
  pointsValue: numeric("points_value").notNull().default("0"),
  /**
   * How the customer authorised the spend (review #3): `otp` — a code sent to
   * the wallet's WhatsApp, `verifiedAt` set once it was entered; `name` — the
   * cashier confirmed the masked name (no sender configured), within the cap.
   */
  verification: text("verification").notNull().default("name"),
  otpHash: text("otp_hash"),
  otpExpiresAt: timestamp("otp_expires_at", { withTimezone: true }),
  otpAttempts: integer("otp_attempts").notNull().default(0),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  redeemedOrderId: uuid("redeemed_order_id"),
  redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
  releasedAt: timestamp("released_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("loyalty_claims_held").on(t.walletId).where(sql`${t.redeemedAt} IS NULL AND ${t.releasedAt} IS NULL`),
]);

export type LoyaltyProgram = typeof loyaltyPrograms.$inferSelect;
export type LoyaltyWallet = typeof loyaltyWallets.$inferSelect;
export type LoyaltyLedgerEntry = typeof loyaltyLedger.$inferSelect;
export type LoyaltyClaim = typeof loyaltyClaims.$inferSelect;
export type LoyaltyCurrency = (typeof loyaltyCurrencyEnum.enumValues)[number];
export type LoyaltyEntryType = (typeof loyaltyEntryTypeEnum.enumValues)[number];
