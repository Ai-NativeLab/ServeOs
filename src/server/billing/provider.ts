import type { Invoice } from "./schema";

export type CreateInvoiceInput = {
  tenantId: string;
  subscriptionId: string;
  amount: string;
  currency: string;
  /** The plan the invoice buys, when it is a plan invoice. */
  planId?: string;
  /** Billing term key and length (see @/shared/billing-terms). Omitted = one month. */
  term?: string;
  termMonths?: number;
};

export interface BillingProvider {
  readonly name: string;
  createInvoice(input: CreateInvoiceInput): Promise<Invoice>;
  settleInvoice(invoiceId: string, method: string, markedBy?: string): Promise<Invoice>;
}
