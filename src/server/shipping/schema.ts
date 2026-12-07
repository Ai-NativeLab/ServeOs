import { pgTable, uuid, text, timestamp, boolean, integer, numeric, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";

/**
 * Where a tenant ships, and for how much (S1). Per TENANT, not per branch:
 * shipping goes out from the business as a whole, which is the point for a
 * seller without premises.
 *
 * `areas` is free text today — the governorates or areas the merchant typed.
 * The structured governorate/area registry (G4, `src/server/checkout-config`)
 * is being built on another branch; when it lands this column becomes a list
 * of its codes (a data migration maps names to codes) and the table keeps its
 * shape. An area belongs to at most one active zone per tenant (enforced in
 * the service), so an address always resolves to exactly one fee.
 */
export const shippingZones = pgTable("shipping_zones", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  nameEn: text("name_en").notNull(),
  nameAr: text("name_ar").notNull(),
  areas: text("areas").array().notNull().default([]),
  fee: numeric("fee").notNull().default("0"),
  /** Merchandise subtotal (after discounts) at or above which shipping is free. Null = never free. */
  freeShippingThreshold: numeric("free_shipping_threshold"),
  etaMinDays: integer("eta_min_days").notNull(),
  etaMaxDays: integer("eta_max_days").notNull(),
  isActive: boolean("is_active").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("shipping_zones_tenant_sort").on(t.tenantId, t.sortOrder)]);

export type ShippingZone = typeof shippingZones.$inferSelect;

/** The destination of a shipped order, as stored on `orders.shipping_address`. */
export type ShippingAddress = {
  /** One of the chosen zone's areas, exactly as the zone spells it. */
  governorate: string;
  /** City or district. */
  city: string;
  /** Street, number. */
  street: string;
  /** Building / floor / apartment. */
  building?: string;
  landmark?: string;
};
