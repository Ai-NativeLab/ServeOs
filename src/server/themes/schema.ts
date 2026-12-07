import { pgTable, uuid, jsonb, text, timestamp } from "drizzle-orm/pg-core";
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
  /** sha-256 (hex) of the live preview token; the token itself is never stored. */
  previewTokenHash: text("preview_token_hash"),
  previewExpiresAt: timestamp("preview_expires_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type StorefrontThemeRow = typeof storefrontThemes.$inferSelect;
