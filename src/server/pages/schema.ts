import { pgTable, uuid, jsonb, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";

/**
 * Storefront pages (#238): the home page's section list, the five policy
 * pages and custom pages. No row (or a null `published`) means the page is
 * not live — for the home page, the store renders exactly as it did before
 * sections existed. Every document column holds a `PageDocument` and is
 * re-validated on read (`storedPageDocument`). FORCE RLS (hand-appended to
 * the migration; guarded by service.test.ts).
 */
export const storefrontPages = pgTable("storefront_pages", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /** "home" | "policy" | "custom" */
  kind: text("kind").notNull(),
  /** "home" for the home page; a policy slug; or the merchant's own slug. */
  slug: text("slug").notNull(),
  draft: jsonb("draft"),
  published: jsonb("published"),
  /** `{ doc: PageDocument | null }` once something was published; null = nothing to revert to. */
  previous: jsonb("previous"),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  publishedBy: uuid("published_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("storefront_pages_tenant_slug_uq").on(t.tenantId, t.slug)]);

export type StorefrontPageRow = typeof storefrontPages.$inferSelect;
