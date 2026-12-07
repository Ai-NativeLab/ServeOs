import { pgTable, uuid, jsonb, text, timestamp, integer, uniqueIndex } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { products } from "@/server/catalog/schema";

/**
 * Single-product landing pages (#239): one product, its own address
 * (/lp/<slug>), a block document versioned like store pages (#238) — draft,
 * published, one-step revert — and a plain view counter. Never hard-deleted
 * (unpublished instead), so an order's `landing_page_id` never dangles.
 * FORCE RLS (hand-appended to the migration; guarded by service.test.ts).
 */
export const landingPages = pgTable("landing_pages", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  productId: uuid("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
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
