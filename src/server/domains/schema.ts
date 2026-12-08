import { pgTable, uuid, text, timestamp, jsonb, uniqueIndex, index, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";
import type { OwnershipChallenge } from "./provider";

export const DOMAIN_STATUSES = ["pending", "verified", "certificate_issued", "misconfigured", "disabled"] as const;
export type DomainStatus = (typeof DOMAIN_STATUSES)[number];
export type DomainRole = "primary" | "redirect";

/** A DNS record the owner must create at their DNS host. */
export type DnsRecord = {
  type: "TXT" | "A" | "CNAME";
  /** Fully qualified name (`www.mystore.com`, `_vercel.mystore.com`). */
  host: string;
  /** Name relative to the apex zone, as most DNS panels want it (`www`, `@`, `_vercel`). */
  name: string;
  value: string;
  purpose: "ownership" | "routing";
};

/**
 * A store's custom domain hosts (spec D6). Tenant data: FORCE RLS, read and
 * written only through `withTenant()`. One row per hostname — the primary and
 * its optional redirect companion — so the global unique index on `hostname`
 * makes any host belong to at most one store, whichever role it plays.
 *
 * The proxy never reads this table (it cannot: RLS fails closed without a
 * tenant). It reads the routing projection on `tenants`, which the domains
 * service writes only for ownership-verified hosts.
 */
export const customDomains = pgTable("custom_domains", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  hostname: text("hostname").notNull(),
  role: text("role").$type<DomainRole>().notNull(),
  apexName: text("apex_name").notNull(),
  status: text("status").$type<DomainStatus>().notNull().default("pending"),
  verification: jsonb("verification").$type<OwnershipChallenge[]>().notNull().default([]),
  dnsRecords: jsonb("dns_records").$type<DnsRecord[]>().notNull().default([]),
  lastError: text("last_error"),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  liveAt: timestamp("live_at", { withTimezone: true }),
  misconfiguredSince: timestamp("misconfigured_since", { withTimezone: true }),
  alertedAt: timestamp("alerted_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("custom_domains_hostname").on(t.hostname),
  uniqueIndex("custom_domains_one_primary").on(t.tenantId).where(sql`role = 'primary'`),
  index("custom_domains_tenant").on(t.tenantId),
  check("custom_domains_role", sql`role IN ('primary', 'redirect')`),
  check("custom_domains_status", sql`status IN ('pending', 'verified', 'certificate_issued', 'misconfigured', 'disabled')`),
  check("custom_domains_hostname_lower", sql`hostname = lower(hostname)`),
]);

export type CustomDomainRow = typeof customDomains.$inferSelect;
