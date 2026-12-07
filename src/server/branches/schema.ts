import { pgTable, uuid, text, timestamp, boolean, integer, numeric, jsonb, uniqueIndex, index, type AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";

/** One entry per weekday. day: 0=Sunday … 6=Saturday. Times are "HH:MM" 24h,
 * interpreted in the branch's local wall-clock. When close < open the window
 * crosses midnight. An empty openingHours array means "no schedule configured"
 * → always within hours (the acceptingOrders toggle still applies). */
export type DayHours = { day: number; open: string; close: string; closed: boolean };
export type OpeningHours = DayHours[];

export const branches = pgTable("branches", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  address: text("address"),
  phone: text("phone"),
  /** Reply-To for supplier correspondence (Spec 5); tenant contactEmail is the fallback. */
  replyToEmail: text("reply_to_email"),
  isActive: boolean("is_active").notNull().default(true),
  acceptingOrders: boolean("accepting_orders").notNull().default(true),
  openingHours: jsonb("opening_hours").$type<OpeningHours>().notNull().default([]),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The governorate (Egypt) or region (Saudi Arabia) level above delivery areas
 * (G4, #226). Store-wide; an area of any branch may belong to one. `code` is
 * the built-in list's key (ISO 3166-2, e.g. `EG-C`) when the governorate came
 * from the default list, null when the merchant made it. FORCE RLS.
 */
export const deliveryGovernorates = pgTable("delivery_governorates", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  code: text("code"),
  nameEn: text("name_en").notNull(),
  nameAr: text("name_ar").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("delivery_governorates_tenant_code").on(t.tenantId, t.code).where(sql`code IS NOT NULL`)]);

export const deliveryAreas = pgTable("delivery_areas", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  branchId: uuid("branch_id").notNull().references(() => branches.id, { onDelete: "cascade" }),
  nameEn: text("name_en").notNull(),
  nameAr: text("name_ar").notNull(),
  deliveryFee: numeric("delivery_fee").notNull().default("0"),
  minOrderAmount: numeric("min_order_amount").notNull().default("0"),
  etaMinutes: integer("eta_minutes"),
  isActive: boolean("is_active").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  /** G4 (#226): the governorate this area sits in. Null for every area made
   *  before governorates existed — they show under "Other areas". */
  governorateId: uuid("governorate_id").references((): AnyPgColumn => deliveryGovernorates.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("delivery_areas_governorate").on(t.governorateId)]);

export type Branch = typeof branches.$inferSelect;
export type NewBranch = typeof branches.$inferInsert;
export type DeliveryArea = typeof deliveryAreas.$inferSelect;
export type NewDeliveryArea = typeof deliveryAreas.$inferInsert;
export type DeliveryGovernorate = typeof deliveryGovernorates.$inferSelect;
