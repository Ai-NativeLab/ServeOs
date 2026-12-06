import type { db } from "@/db/client";
import type { Invoice } from "./schema";

/** A transaction the caller already holds. A provider that writes locally must
 *  write on it, so settlement and what follows commit or roll back together. */
export type BillingTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type CreateInvoiceInput = {
  tenantId: string;
  subscriptionId: string;
  /** What the tenant has to pay. */
  amount: string;
  currency: string;
  /** Unused paid time carried over from the plan being replaced. Omitted = none. */
  credit?: string;
  /** The plan the invoice buys, when it is a plan invoice. */
  planId?: string;
  /** Billing term key and length (see @/shared/billing-terms). Omitted = one month. */
  term?: string;
  termMonths?: number;
};

/**
 * THE SEAM between billing and whoever takes the money. Every invoice is
 * raised with `createInvoice` and every route to "paid" goes through
 * `settleInvoice` (billing/service.ts `settleInTx`); nothing else writes an
 * invoice's `paid` status.
 */
export interface BillingProvider {
  readonly name: string;
  createInvoice(input: CreateInvoiceInput): Promise<Invoice>;
  /** Marks the invoice paid. With `tx`, on the caller's transaction. */
  settleInvoice(invoiceId: string, method: string, markedBy?: string, tx?: BillingTx): Promise<Invoice>;
}
