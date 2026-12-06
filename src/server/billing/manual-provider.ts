import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { invoices, type Invoice } from "./schema";
import type { BillingProvider, BillingTx, CreateInvoiceInput } from "./provider";

export class ManualBillingProvider implements BillingProvider {
  readonly name = "manual";

  async createInvoice(input: CreateInvoiceInput): Promise<Invoice> {
    const [inv] = await db
      .insert(invoices)
      .values({
        tenantId: input.tenantId,
        subscriptionId: input.subscriptionId,
        amount: input.amount,
        credit: input.credit ?? "0",
        currency: input.currency,
        planId: input.planId ?? null,
        term: input.term ?? null,
        termMonths: input.termMonths ?? 1,
        status: "open",
      })
      .returning();
    return inv;
  }

  async settleInvoice(invoiceId: string, method: string, markedBy?: string, tx?: BillingTx): Promise<Invoice> {
    const [inv] = await (tx ?? db)
      .update(invoices)
      .set({ status: "paid", method, markedBy, paidAt: new Date() })
      .where(eq(invoices.id, invoiceId))
      .returning();
    if (!inv) throw new Error("Invoice not found");
    return inv;
  }
}
