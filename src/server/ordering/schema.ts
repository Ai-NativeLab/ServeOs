import { pgTable, uuid, text, timestamp, integer, numeric, jsonb, pgEnum, index, boolean } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { users } from "@/server/auth/schema";

export const orderStatusEnum = pgEnum("order_status", [
  "pending", "confirmed", "preparing", "ready", "out_for_delivery", "completed", "rejected", "cancelled",
]);
export const fulfillmentTypeEnum = pgEnum("fulfillment_type", ["pickup", "delivery"]);
export const orderChannelEnum = pgEnum("order_channel", ["web", "pos", "whatsapp"]);
export const paymentStatusEnum = pgEnum("payment_status", ["unpaid", "pending_verification", "partially_paid", "paid", "refunded", "partially_refunded"]);
/** P3: pharmacist review is a SEPARATE axis from order_status (decision R2) —
 *  it gates pending -> confirmed without adding a status every vertical sees. */
export const rxReviewStatusEnum = pgEnum("rx_review_status", ["not_required", "pending", "approved", "rejected"]);
export const paymentMethodEnum = pgEnum("payment_method", ["cash", "instapay", "vodafone_cash", "mobile_wallet"]);

export type OrderStatus = (typeof orderStatusEnum.enumValues)[number];
export type FulfillmentType = (typeof fulfillmentTypeEnum.enumValues)[number];

export const orders = pgTable("orders", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  branchId: uuid("branch_id").notNull().references(() => branches.id, { onDelete: "restrict" }),
  orderNumber: integer("order_number").notNull(),
  status: orderStatusEnum("status").notNull().default("pending"),
  fulfillmentType: fulfillmentTypeEnum("fulfillment_type").notNull(),
  channel: orderChannelEnum("channel").notNull().default("web"),
  paymentStatus: paymentStatusEnum("payment_status").notNull().default("unpaid"),
  paymentMethod: paymentMethodEnum("payment_method").notNull().default("cash"),
  paymentReference: text("payment_reference"),
  paymentProofUrl: text("payment_proof_url"),
  /**
   * #227 review: set when an edit changes the total of an order whose offline
   * payment proof is still awaiting verification — the total the customer's
   * transfer was made FOR. While set, the payments queue shows the mismatch and
   * `confirmOrderPayment` requires an explicit re-check. Null otherwise, and
   * cleared when the total returns to it or the payment is resolved.
   */
  paymentProofTotal: numeric("payment_proof_total"),
  paymentProviderRef: text("payment_provider_ref"),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone").notNull(),
  /**
   * FISCAL DOCUMENT DELIVERY ONLY — NEVER MARKETING. This sentence is the
   * contract, not a preference, and it is written here because there is nowhere
   * else it could live: ServeOS has no marketing-consent flag on any table, so
   * NOTHING IN THE SCHEMA CAN REFUSE A MARKETING SEND EXCEPT THIS JSDOC. A
   * column of customer addresses with no stated purpose is a column that gets
   * repurposed, and the repurposing does not look like a decision when it
   * happens — it looks like `select customer_email from orders` in a campaign
   * script two quarters from now, written by someone who never saw this comment
   * because they never opened this file.
   *
   * So, in as many words: this address may be used to send the customer THEIR
   * OWN tax document for THIS order (round 2, Task 7 —
   * `@/server/fiscal/customer-email`) and for nothing else. Not a newsletter,
   * not an abandoned-cart nudge, not a loyalty invitation, not "we're open on
   * Eid". Adding any such use means adding a consent flag and a withdrawal
   * path FIRST; until one exists, this contract IS the refusal.
   *
   * WHY IT IS CAPTURED AT ALL, and why it is optional. An online order's ETA
   * receipt is written by the reconciliation sweep 5-20 minutes after payment
   * (addendum §6), long after the customer has closed the status page — so the
   * storefront's fiscal block is what a REVISIT shows, and the email is the
   * customer's only reliable copy of the QR. Optional because a tax receipt is
   * the seller's obligation to FILE, not the buyer's obligation to receive: no
   * address simply means no send (`resolveFiscalEmailRecipient`), never a
   * blocked checkout and never a blocked acceptance.
   *
   * NULLABLE FOREVER, and not backfillable. Every order placed before this
   * column existed has null here, and so does every POS sale — the till
   * captures no email at any point in its flow (recorded as scope in Task 7,
   * not as an oversight). A signed-in customer's `customers.email` is the
   * second rung of the resolution ladder and covers some of that gap; a guest
   * who leaves this blank is simply not emailed.
   */
  customerEmail: text("customer_email"),
  notes: text("notes"),
  cashierUserId: uuid("cashier_user_id"),
  rxReviewStatus: rxReviewStatusEnum("rx_review_status").notNull().default("not_required"),
  /** P2: set when a signed-in customer checks out; guest orders stay null forever. */
  customerId: uuid("customer_id"),
  discountAmount: numeric("discount_amount").notNull().default("0"),
  discountReason: text("discount_reason"),
  deliveryAreaId: uuid("delivery_area_id"),
  deliveryAreaNameSnapshot: text("delivery_area_name_snapshot"),
  deliveryAddressText: text("delivery_address_text"),
  subtotal: numeric("subtotal").notNull(),
  vatRateSnapshot: numeric("vat_rate_snapshot").notNull(),
  vatAmount: numeric("vat_amount").notNull(),
  serviceChargeAmount: numeric("service_charge_amount"),
  deliveryFee: numeric("delivery_fee").notNull().default("0"),
  total: numeric("total").notNull(),
  statusToken: text("status_token").notNull().unique(),
  scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
  cancelReason: text("cancel_reason"),
  /**
   * G7: true while the order is still in play (not completed / rejected /
   * cancelled). Kept in step with `status` by the database trigger
   * `orders_set_is_open` (migration 0056); application code never writes it.
   *
   * IT EXISTS BECAUSE AN INDEX ON `status` CANNOT BE USED UNDER RLS. Every
   * query on this table runs behind the tenant policy, and Postgres will only
   * use a condition from the QUERY as an index condition (or to prove a partial
   * index's predicate) if its operator is LEAKPROOF. Enum equality (`enum_eq`)
   * is not, and neither is the enum-to-text cast. Measured on a 300,000-order
   * tenant: `WHERE status = 'pending'` walks every one of the tenant's orders
   * (57–920 ms) whether or not an index on `(tenant_id, status, …)` exists. A
   * bare boolean column IS leakproof, so `WHERE is_open` reaches the partial
   * index below and the same queue reads in 0.02 ms. Any query for open
   * statuses should add `eq(orders.isOpen, true)` next to its status condition
   * — see `searchOrders` and `pendingOrderCount`.
   *
   * Why a trigger and not a generated column (#227 review): adding a STORED
   * generated column rewrites the whole table under an ACCESS EXCLUSIVE lock.
   * An ordinary column with a constant default is added without a rewrite.
   *
   * THE INVARIANT IS ONE-SIDED: an open order is never `false`. A closed order
   * may still read `true` (the default every pre-existing row got, until
   * migration 0057's backfill reaches it) — harmless, because every query pairs
   * `is_open` with its status condition; it only makes the index larger.
   */
  isOpen: boolean("is_open").notNull().default(true),
  /** G7: the staff member this order is assigned to (null = unassigned). SET
   *  NULL on user delete — an order outlives the person who handled it. */
  assignedUserId: uuid("assigned_user_id").references(() => users.id, { onDelete: "set null" }),
  assignedAt: timestamp("assigned_at", { withTimezone: true }),
  placedAt: timestamp("placed_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // G7 (docs/moai/specs/2026-12-07-order-operations-design.md §4). Three older
  // indexes — orders_tenant_branch_placed, orders_order_number,
  // orders_customer_phone — exist in the database but were hand-appended to
  // migration 0037 and are deliberately NOT declared here: declaring them now
  // would make drizzle-kit emit a second CREATE for indexes that already exist.
  //
  // The list order + keyset cursor, date ranges, and the bounded newest-first
  // walk every text search and low-cardinality filter rides on.
  //
  // Declared ASCENDING on purpose. The list reads `ORDER BY placed_at DESC, id
  // DESC`, which a BACKWARD scan of an ascending index satisfies exactly; a
  // `DESC NULLS LAST` index (what `.desc()` emits) does not match that ORDER
  // BY's default NULLS FIRST and would be ignored for ordering.
  index("orders_tenant_placed").on(t.tenantId, t.placedAt, t.id),
  // The live queue (pending / preparing / ready tabs, the sidebar's pending
  // count): only the orders still in play, which is tens of rows however long
  // the history grows. Keyed on `is_open`, not `status` — see that column.
  index("orders_tenant_open_placed").on(t.tenantId, t.placedAt, t.id).where(sql`${t.isOpen}`),
  // "My orders". Partial: almost every historical row is unassigned.
  index("orders_tenant_assignee_placed").on(t.tenantId, t.assignedUserId, t.placedAt, t.id)
    .where(sql`${t.assignedUserId} IS NOT NULL`),
]);

export type SelectedModifier = {
  groupNameEn: string; groupNameAr: string; optionNameEn: string; optionNameAr: string; priceDelta: string;
};

export const orderItems = pgTable("order_items", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  productId: uuid("product_id").notNull(),
  variantId: uuid("variant_id"),
  variantNameEn: text("variant_name_en"),
  variantNameAr: text("variant_name_ar"),
  nameEn: text("name_en").notNull(),
  nameAr: text("name_ar").notNull(),
  unitBasePrice: numeric("unit_base_price").notNull(),
  quantity: integer("quantity").notNull(),
  lineTotal: numeric("line_total").notNull(),
  discountAmount: numeric("discount_amount").notNull().default("0"),
  selectedModifiers: jsonb("selected_modifiers").$type<SelectedModifier[]>().notNull().default([]),
  /** P4: the cut-list dimensions this line was priced from. Null for every
   *  non-dimensional line (every vertical except timber). */
  dimensions: jsonb("dimensions").$type<{ lengthMm?: number; widthMm?: number; thicknessMm?: number }>(),
});

export const orderStatusEvents = pgTable("order_status_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  fromStatus: orderStatusEnum("from_status"),
  toStatus: orderStatusEnum("to_status").notNull(),
  changedByUserId: uuid("changed_by_user_id"),
  reason: text("reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * G7: STAFF-ONLY notes on an order. Never shown to the customer — not on the
 * order status page, not on a receipt, not on a printed invoice or packing
 * slip, not in an export. That is why they are a table of their own rather than
 * a column on `orders`: no query that already selects an order can pick one up
 * by accident. Append-only: a note is a handover record.
 *
 * `authorName` is a snapshot so a note still reads after its author is
 * deactivated or deleted (`authorUserId` goes NULL).
 */
export const orderNotes = pgTable("order_notes", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
  authorName: text("author_name").notNull(),
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("order_notes_order").on(t.orderId, t.createdAt)]);

/** What an order looked like on one side of an edit. Money as numeric strings. */
export type OrderEditSnapshot = {
  fulfillmentType: FulfillmentType;
  deliveryAreaId: string | null;
  deliveryAreaName: string | null;
  deliveryAddressText: string | null;
  notes: string | null;
  items: Array<{
    id: string; productId: string; variantId: string | null; nameEn: string; nameAr: string;
    quantity: number; lineTotal: string;
  }>;
  subtotal: string;
  discountAmount: string;
  serviceChargeAmount: string | null;
  vatAmount: string;
  deliveryFee: string;
  total: string;
};

/**
 * G7: one row per edit of an order's content, with the full before and after.
 * Separate from `order_status_events`, whose `to_status` is NOT NULL and means
 * "the fulfilment status moved". This row may hold the delivery address, which
 * is why the before/after lives here (tenant-scoped, deleted with the order)
 * and the audit chain's `order.edited` event carries field names and money only.
 */
export const orderEditEvents = pgTable("order_edit_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  editedByUserId: uuid("edited_by_user_id").references(() => users.id, { onDelete: "set null" }),
  editorName: text("editor_name").notNull(),
  changes: jsonb("changes").$type<{ before: OrderEditSnapshot; after: OrderEditSnapshot }>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("order_edit_events_order").on(t.orderId, t.createdAt)]);

export type Order = typeof orders.$inferSelect;
export type OrderNote = typeof orderNotes.$inferSelect;
export type OrderEditEvent = typeof orderEditEvents.$inferSelect;
export type NewOrder = typeof orders.$inferInsert;
export type OrderItem = typeof orderItems.$inferSelect;
export type OrderStatusEvent = typeof orderStatusEvents.$inferSelect;
export type OrderWithItems = Order & { items: OrderItem[] };
export type OrderDetail = Order & { items: OrderItem[]; events: OrderStatusEvent[] };
