"use server";
import { revalidatePath } from "next/cache";
import { requireBillingPermission } from "../billing-permission";
import { actionAudit } from "@/server/audit/action-context";
import { cancelInvoice, createPlanInvoice, submitInvoiceProof, listInvoicesForTenant } from "@/server/billing/service";
import { requestPlanByEnquiry } from "@/server/billing/plan-request";
import { OutstandingInvoiceExistsError } from "@/server/billing/errors";
import type { Invoice } from "@/server/billing/schema";
import { listPlans } from "@/server/subscription";
import { DEFAULT_TERM_KEY, OFFERED_TERMS } from "@/shared/billing-terms";
import { domainErrorValue } from "../../action-errors";

const BILLING_PATH = "/dashboard/settings/billing";
const OUTSTANDING_STATUSES = new Set<Invoice["status"]>(["open", "pending_verification"]);

/**
 * Self-serve upgrade, step one: choose a plan and a term, get an invoice. The
 * invoice is then paid by proof (submitInvoiceProofAction) and confirmed by a
 * platform admin — the manual BillingProvider.
 */
export async function subscribeToPlanAction(planId: string, formData: FormData) {
  const ctx = await requireBillingPermission();
  // Only a term buyers are offered: `monthly` exists in the code but is below
  // the three-month minimum, and a crafted form must not be able to choose it.
  const term = OFFERED_TERMS.find((t) => t.key === String(formData.get("term") ?? DEFAULT_TERM_KEY));
  if (!term) return { error: "Choose a billing term." };
  try {
    // Guard: never open a second plan invoice while one is still open or
    // pending_verification — otherwise an admin could later confirm the wrong
    // (out-of-order) invoice and mis-set the plan. See Task 10 brief.
    const existing = await listInvoicesForTenant(ctx.tenantId);
    if (existing.some((inv) => OUTSTANDING_STATUSES.has(inv.status))) {
      throw new OutstandingInvoiceExistsError();
    }
    await createPlanInvoice(ctx.tenantId, planId, { term: term.key, audit: await actionAudit(ctx) });
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(BILLING_PATH);
}

/** Withdraws an invoice the merchant has not paid, so a wrong plan or term is
 *  not a dead end (only one invoice can be outstanding at a time). */
export async function cancelInvoiceAction(invoiceId: string) {
  const ctx = await requireBillingPermission();
  try {
    await cancelInvoice(ctx.tenantId, invoiceId, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(BILLING_PATH);
}

/**
 * For a tenant that cannot invoice itself (its currency's prices are still
 * provisional): asks for the plan through the enquiry path instead.
 */
export async function requestPlanAction(planKey: string) {
  const ctx = await requireBillingPermission();
  // The key arrives from the client: only a plan that exists can be asked for.
  if (!(await listPlans()).some((p) => p.key === planKey)) return { error: "Unknown plan." };
  await requestPlanByEnquiry(ctx.tenantId, planKey, ctx.user.id, await actionAudit(ctx));
  revalidatePath(BILLING_PATH);
}

export async function submitInvoiceProofAction(invoiceId: string, formData: FormData) {
  const ctx = await requireBillingPermission();
  try {
    await submitInvoiceProof(ctx.tenantId, invoiceId, {
      reference: formData.get("reference") ? String(formData.get("reference")) : null,
      screenshotUrl: formData.get("screenshotUrl") ? String(formData.get("screenshotUrl")) : null,
    }, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(BILLING_PATH);
}
