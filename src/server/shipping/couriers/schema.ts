import { pgTable, pgEnum, uuid, text, timestamp, boolean, jsonb, uniqueIndex } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { COURIER_CODES } from "./types";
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

export type CourierAccount = typeof courierAccounts.$inferSelect;
