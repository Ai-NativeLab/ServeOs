import { pgTable, uuid, jsonb, text, timestamp, integer, uniqueIndex, date, primaryKey } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { products } from "@/server/catalog/schema";

/**
 * Single-product landing pages (#239): one product, its own address
 * (/lp/<slug>), a block document versioned like store pages (#238) — draft,
 * published, one-step revert — and a plain view counter. Never hard-deleted
 * (unpublished instead, also when its product is deleted), so an order's
 * `landing_page_id` never dangles.
 * FORCE RLS (hand-appended to the migration; guarded by service.test.ts).
 */
export const landingPages = pgTable("landing_pages", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /**
   * The product the page sells. Null once that product is deleted: the page
   * is kept (unpublished, `landing.product_removed`) and listed as needing a
   * product — `releaseLandingPagesOfProduct` does it on the deleting
   * transaction, and SET NULL is only the backstop.
   */
  productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
  slug: text("slug").notNull(),
  draft: jsonb("draft"),
  published: jsonb("published"),
  /** `{ doc: PageDocument | null }` once something was published; null = nothing to revert to. */
  previous: jsonb("previous"),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  publishedBy: uuid("published_by").references(() => users.id, { onDelete: "set null" }),
  viewCount: integer("view_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("landing_pages_tenant_slug_uq").on(t.tenantId, t.slug)]);

export type LandingPageRow = typeof landingPages.$inferSelect;

/**
 * Who has already been counted today, per landing page (#239): one row per
 * page, UTC day and visitor, so a reload or a second tab is not a second
 * view. `visitor` is a SHA-256 of the page, the day, the address and the user
 * agent — no address or user agent is stored, and the key changes daily.
 * Rows from earlier days are deleted as the page's next view is counted.
 * FORCE RLS (hand-appended to the migration).
 */
export const landingPageViews = pgTable("landing_page_views", {
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  landingPageId: uuid("landing_page_id").notNull().references(() => landingPages.id, { onDelete: "cascade" }),
  day: date("day").notNull(),
  visitor: text("visitor").notNull(),
}, (t) => [primaryKey({ columns: [t.landingPageId, t.day, t.visitor] })]);
