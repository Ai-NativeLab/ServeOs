import { pgTable, uuid, jsonb, text, timestamp, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";

/**
 * One row per tenant that has ever opened the theme customizer. No row, or a
 * null `published`, means the store renders exactly as it did before themes
 * existed. Every jsonb column holds a `StoredTheme` and is re-validated on
 * read (`parseStoredTheme`) — a malformed value is ignored, never rendered.
 * FORCE RLS (hand-appended to the migration; guarded by schema.test.ts).
 */
export const storefrontThemes = pgTable("storefront_themes", {
  tenantId: uuid("tenant_id").primaryKey().references(() => tenants.id, { onDelete: "cascade" }),
  draft: jsonb("draft"),
  published: jsonb("published"),
  /**
   * The one-step revert target, wrapped: `{ theme: StoredTheme | null }` once
   * something was published (`theme: null` = the original, pre-theme look);
   * null when there is nothing to revert to.
   */
  previous: jsonb("previous"),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  publishedBy: uuid("published_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type StorefrontThemeRow = typeof storefrontThemes.$inferSelect;

/**
 * Live customizer preview links — one per customizer session, each with its
 * own expiry (renewed while that customizer stays open), so a second tab or
 * a colleague opening the customizer no longer kills the first one's
 * preview. Only the sha-256 (hex) of a token is stored. Bounded per store by
 * the service. FORCE RLS, like storefront_themes.
 */
export const storefrontThemePreviewTokens = pgTable("storefront_theme_preview_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("storefront_theme_preview_tokens_tenant_idx").on(t.tenantId, t.expiresAt)]);

export type StorefrontThemePreviewTokenRow = typeof storefrontThemePreviewTokens.$inferSelect;
