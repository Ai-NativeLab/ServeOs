import { pgTable, uuid, text, timestamp, numeric, integer, pgEnum, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";
import { subscriptions, plans } from "@/server/subscription/schema";
import { users } from "@/server/auth/schema";

export const invoiceStatus = pgEnum("invoice_status", ["open", "pending_verification", "paid", "void"]);

export const invoices = pgTable("invoices", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  subscriptionId: uuid("subscription_id").notNull().references(() => subscriptions.id, { onDelete: "cascade" }),
  // Target plan for a manual plan-invoice (set by createPlanInvoice); null for
  // invoices created via the generic BillingProvider interface.
  planId: uuid("plan_id").references(() => plans.id),
  // What the tenant has to pay: the term price less `credit`. Never negative.
  amount: numeric("amount").notNull(),
  // Unused paid time on the plan being replaced, carried over pro rata when the
  // invoice is an upgrade. The term's full price is amount + credit.
  credit: numeric("credit").notNull().default("0"),
  currency: text("currency").notNull(),
  // The billing term this invoice buys (see @/shared/billing-terms). `term` is
  // null and `term_months` 1 on invoices raised before terms existed — they
  // were, and are counted as, one month.
  term: text("term"),
  termMonths: integer("term_months").notNull().default(1),
  // The service period this invoice paid for, stamped when it is confirmed.
  // This is the stored history platform MRR is computed from: an invoice
  // contributes amount / term_months to every day inside its period.
  periodStart: timestamp("period_start", { withTimezone: true }),
  periodEnd: timestamp("period_end", { withTimezone: true }),
  status: invoiceStatus("status").notNull().default("open"),
  method: text("method"), // bank | cash | manual
  paymentReference: text("payment_reference"),
  paymentProofUrl: text("payment_proof_url"),
  // When the tenant submitted proof — the start of the wait for verification,
  // during which the overdue clock is paused.
  proofSubmittedAt: timestamp("proof_submitted_at", { withTimezone: true }),
  providerRef: text("provider_ref"),
  markedBy: uuid("marked_by").references(() => users.id),
  paidAt: timestamp("paid_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // At most one outstanding (open or pending_verification) invoice per tenant
  // — enforced in the DB so a concurrent double-submit of subscribeToPlanAction
  // can't create two open invoices (the pre-check in the action is racy on its
  // own). See src/server/payments/offline/methods.schema.ts for the same
  // pattern applied to offline methods.
  uniqueIndex("invoices_one_outstanding_per_tenant").on(t.tenantId).where(sql`status in ('open','pending_verification')`),
]);

export type Invoice = typeof invoices.$inferSelect;
