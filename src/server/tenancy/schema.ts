import { pgTable, uuid, text, timestamp, pgEnum, jsonb, boolean } from "drizzle-orm/pg-core";

export const tenantStatus = pgEnum("tenant_status", [
  "onboarding",
  "trial",
  "active",
  "suspended",
  "rejected",
]);

export const vertical = pgEnum("vertical", ["restaurant", "retail", "pharmacy", "timber"]);

export const tenants = pgTable("tenants", {
  id: uuid("id").defaultRandom().primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  status: tenantStatus("status").notNull().default("onboarding"),
  country: text("country").notNull(), // "EG" | "SA"
  currency: text("currency").notNull().default("EGP"),
  defaultLocale: text("default_locale").notNull().default("ar"),
  timezone: text("timezone").notNull().default("Africa/Cairo"),
  /** Fallback Reply-To when a branch has none (Spec 5). */
  contactEmail: text("contact_email"),
  /**
   * Custom-domain ROUTING PROJECTION (spec D6), read by the proxy on every
   * custom-host request. Written only by `src/server/domains`, and only for
   * hosts whose ownership the provider has verified — an unverified host is
   * never here, so it can never resolve. `customDomain` is the primary host,
   * `customDomainAlias` its www/apex companion (308 → primary), and
   * `customDomainLive` says the primary is healthy enough to be canonical.
   */
  customDomain: text("custom_domain").unique(),
  customDomainAlias: text("custom_domain_alias").unique(),
  customDomainLive: boolean("custom_domain_live").notNull().default(false),
  logoUrl: text("logo_url"),
  coverImageUrl: text("cover_image_url"),
  tagline: text("tagline"),
  cuisine: text("cuisine"),
  primaryColor: text("primary_color").notNull().default("#0F172A"),
  theme: text("theme").notNull().default("default"),
  vertical: vertical("vertical").notNull().default("restaurant"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Tenant = typeof tenants.$inferSelect;
export type NewTenant = typeof tenants.$inferInsert;

export const tenantSettings = pgTable("tenant_settings", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  data: jsonb("data").notNull().default({}),
});
export type TenantSettings = typeof tenantSettings.$inferSelect;
