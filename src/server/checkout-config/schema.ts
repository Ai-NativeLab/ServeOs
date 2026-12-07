import { pgTable, uuid, text, timestamp, boolean, integer, uniqueIndex } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";

/**
 * The store's checkout field registry (G4, #226). One row per field the
 * merchant has configured; a field with no row uses the built-in default
 * (`resolveCheckoutFields` in `@/lib/checkout-fields`). FORCE RLS.
 */
export const checkoutFields = pgTable("checkout_fields", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /** A `CheckoutFieldKey`; text rather than an enum so a new key needs no migration. */
  key: text("key").notNull(),
  /** Null = the built-in label from the storefront dictionary. */
  labelEn: text("label_en"),
  labelAr: text("label_ar"),
  placeholderEn: text("placeholder_en"),
  placeholderAr: text("placeholder_ar"),
  required: boolean("required").notNull().default(false),
  active: boolean("active").notNull().default(false),
  position: integer("position").notNull().default(0),
  /** `email` only: the merchant designated this field as the ETA tax-receipt
   *  address (spec §2). False = a contact address, never sent a receipt. */
  receiptEmail: boolean("receipt_email").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("checkout_fields_tenant_key").on(t.tenantId, t.key)]);

export type CheckoutFieldRecord = typeof checkoutFields.$inferSelect;
