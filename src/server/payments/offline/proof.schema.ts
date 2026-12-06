import { pgTable, uuid, text, integer, timestamp, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { orders } from "@/server/ordering/schema";

/**
 * One row per payment receipt a shopper uploaded at checkout (R4).
 *
 * It is three things at once, which is why it is a table and not a column:
 *  - the LEDGER the hourly upload caps are counted from (per client address
 *    and per store), written in the same transaction that checks them;
 *  - the HANDLE an order claims — checkout sends this row's id, never a path
 *    or URL, and `placeOrder` copies `path` onto the order when it attaches;
 *  - the WORK LIST for cleanup — a row never attached to an order, or replaced
 *    by a newer upload, names an object to delete from storage.
 *
 * `path` is the object's path inside the PRIVATE `payment-proofs` bucket. A
 * receipt is personal data (names, account numbers, balances); nothing here
 * is ever a public URL. Staff see it through a short-lived signed URL.
 *
 * Tenant data: RLS-backed like every other tenant table (block hand-appended
 * to the migration, per drizzle/0019).
 */
export const paymentProofUploads = pgTable("payment_proof_uploads", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  path: text("path").notNull(),
  contentType: text("content_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  /** The uploader's address as the proxy reported it; null when it reported none. */
  ip: text("ip"),
  /** Set when an order claims this receipt. Null = not (yet) attached. */
  orderId: uuid("order_id").references(() => orders.id, { onDelete: "set null" }),
  attachedAt: timestamp("attached_at", { withTimezone: true }),
  /** Set when the shopper uploaded a different image in its place. */
  replacedAt: timestamp("replaced_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // The hourly caps: "this tenant's uploads since T", optionally for one address.
  index("payment_proof_uploads_tenant_created").on(t.tenantId, t.createdAt),
  index("payment_proof_uploads_order").on(t.orderId),
]);

export type PaymentProofUpload = typeof paymentProofUploads.$inferSelect;
