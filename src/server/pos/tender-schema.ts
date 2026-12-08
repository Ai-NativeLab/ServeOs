import { pgTable, uuid, text, timestamp, numeric, jsonb, pgEnum, uniqueIndex, index, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { users } from "@/server/auth/schema";
import { orders, orderItems } from "@/server/ordering/schema";
import { posDevices } from "./schema";

/** `wallet` is written only by an online gateway payment (#49); the till offers cash/card/other. */
export const posTenderMethodEnum = pgEnum("pos_tender_method", ["cash", "card", "other", "wallet"]);
export const posAdjustmentTypeEnum = pgEnum("pos_adjustment_type", [
  "line_discount", "order_discount", "line_void", "order_void",
]);

/** #232 review: the ways a balance is recorded on the dashboard. Never plain counter cash — that goes through the till. */
export const COLLECTED_VIA = ["courier", "bank_transfer", "card_terminal", "other"] as const;
export type CollectedVia = (typeof COLLECTED_VIA)[number];

/**
 * The money source of truth for a POS sale. One row per tender, so a split
 * payment is simply two rows. `shiftId` is unused in this spec — Spec 2
 * (Shifts & Cash Drawer) populates it, which is why it is nullable now.
 */
export const orderPayments = pgTable("order_payments", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  method: posTenderMethodEnum("method").notNull(),
  amount: numeric("amount").notNull(),
  tipAmount: numeric("tip_amount").notNull().default("0"),
  tenderedAmount: numeric("tendered_amount"),
  changeAmount: numeric("change_amount"),
  reference: text("reference"),
  /** The cashier. Null only for an online gateway payment, which has none (#49). */
  takenByUserId: uuid("taken_by_user_id").references(() => users.id),
  shiftId: uuid("shift_id"),
  clientPaymentId: text("client_payment_id").notNull(),
  /** Gateway provenance (#49). All null for a till tender. */
  gatewayProvider: text("gateway_provider"),
  /** The gateway's transaction id — the key settlement matching joins on. */
  processorTxnId: text("processor_txn_id"),
  /** Gateway rows only: `captured` | `voided`. Null = a till tender, settled by definition. */
  status: text("status"),
  /** Non-sensitive facts for settlement: gateway order id, integration id, source type, last 4, is_live, raw commission. */
  processorMeta: jsonb("processor_meta").$type<Record<string, unknown>>(),
  /**
   * #232 review: how a balance recorded on the DASHBOARD reached the store —
   * money taken outside any till, so it is in no shift and no X/Z report. Null
   * for every other tender (till, gateway, confirmed transfer). The daily
   * "collected outside the till" report lists exactly these rows.
   */
  collectedVia: text("collected_via").$type<CollectedVia>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("order_payments_collected_via", sql`${t.collectedVia} is null or ${t.collectedVia} in ('courier','bank_transfer','card_terminal','other')`),
  uniqueIndex("order_payments_order_client").on(t.orderId, t.clientPaymentId),
  index("order_payments_order").on(t.orderId),
  // One gateway transaction can never become two tenders.
  uniqueIndex("order_payments_processor_txn").on(t.gatewayProvider, t.processorTxnId).where(sql`processor_txn_id IS NOT NULL`),
]);

/** Append-only audit trail: every discount and void, who did it, who approved it. */
export const posAdjustmentEvents = pgTable("pos_adjustment_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  orderItemId: uuid("order_item_id").references(() => orderItems.id, { onDelete: "cascade" }),
  type: posAdjustmentTypeEnum("type").notNull(),
  amount: numeric("amount").notNull(),
  reasonCode: text("reason_code").notNull(),
  reasonText: text("reason_text"),
  byUserId: uuid("by_user_id").notNull().references(() => users.id),
  authorizedByUserId: uuid("authorized_by_user_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("pos_adjustment_events_order").on(t.orderId)]);

/** A parked sale. Server-side so till 2 can recall what till 1 parked. */
export const posHeldTickets = pgTable("pos_held_tickets", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  branchId: uuid("branch_id").notNull().references(() => branches.id, { onDelete: "cascade" }),
  deviceId: uuid("device_id").notNull().references(() => posDevices.id, { onDelete: "cascade" }),
  cashierUserId: uuid("cashier_user_id").notNull().references(() => users.id),
  label: text("label").notNull(),
  draftJson: jsonb("draft_json").notNull(),
  // Offline ticket identity: the id the device minted while disconnected.
  // Null for tickets held online. A later ticket.discarded/ticket.recalled
  // sync event references THIS, not the server-minted id.
  clientTicketId: uuid("client_ticket_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("pos_held_tickets_branch").on(t.branchId),
  // Partial: only rows that HAVE a client id participate in the uniqueness
  // check — tickets held online (clientTicketId NULL) must not collide.
  uniqueIndex("pos_held_tickets_device_client").on(t.deviceId, t.clientTicketId).where(sql`client_ticket_id IS NOT NULL`),
]);

export type OrderPayment = typeof orderPayments.$inferSelect;
export type PosAdjustmentEvent = typeof posAdjustmentEvents.$inferSelect;
export type PosHeldTicket = typeof posHeldTickets.$inferSelect;
