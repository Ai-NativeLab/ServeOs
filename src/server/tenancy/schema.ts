import { pgTable, uuid, text, timestamp, pgEnum, jsonb } from "drizzle-orm/pg-core";

export const tenantStatus = pgEnum("tenant_status", [
  "onboarding",
  "trial",
  "active",
  "suspended",
  "rejected",
]);

// Must equal VERTICAL_IDS (src/server/verticals/types.ts) — vertical-enum.test.ts holds them together.
export const vertical = pgEnum("vertical", ["restaurant", "retail", "pharmacy", "timber", "online_store"]);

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
  customDomain: text("custom_domain").unique(),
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
