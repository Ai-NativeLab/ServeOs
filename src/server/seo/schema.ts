import { pgTable, uuid, text, timestamp, pgEnum, uniqueIndex } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";

export const catalogSlugKindEnum = pgEnum("catalog_slug_kind", ["product", "category"]);

/**
 * Every slug a product or category has had (G2, S3). A request for an old slug
 * answers 308 to the item's current URL, so a link shared before a rename of
 * the slug keeps working. A retired slug may be taken by a new item; its row
 * is then removed (the live slug wins).
 */
export const catalogSlugRedirects = pgTable("catalog_slug_redirects", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  kind: catalogSlugKindEnum("kind").notNull(),
  oldSlug: text("old_slug").notNull(),
  /** The product or category id; not a foreign key because it names either table. */
  targetId: uuid("target_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("catalog_slug_redirects_slug").on(t.tenantId, t.kind, t.oldSlug)]);

export type CatalogSlugKind = (typeof catalogSlugKindEnum.enumValues)[number];
