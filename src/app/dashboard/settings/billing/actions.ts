"use server";
import { revalidatePath } from "next/cache";
import { requireBillingPermission } from "../billing-permission";
import { requestPlanUpgrade } from "@/server/tenancy/settings";
import { actionAudit } from "@/server/audit/action-context";
import { createPlanInvoice, submitInvoiceProof, listInvoicesForTenant } from "@/server/billing/service";
import { OutstandingInvoiceExistsError } from "@/server/billing/errors";
import type { Invoice } from "@/server/billing/schema";
import { DEFAULT_TERM_KEY, OFFERED_TERMS } from "@/shared/billing-terms";
import { domainErrorValue } from "../../action-errors";

export async function requestUpgradeAction(planKey: string) {
  const ctx = await requireBillingPermission();
  await requestPlanUpgrade(ctx.tenantId, planKey, await actionAudit(ctx));
  revalidatePath("/dashboard/settings/billing");
}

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
  revalidatePath("/dashboard/settings/billing");
}

export async function submitInvoiceProofAction(invoiceId: string, formData: FormData) {
  const { tenantId } = await requireBillingPermission();
  await submitInvoiceProof(tenantId, invoiceId, {
    reference: formData.get("reference") ? String(formData.get("reference")) : null,
    screenshotUrl: formData.get("screenshotUrl") ? String(formData.get("screenshotUrl")) : null,
  });
  revalidatePath("/dashboard/settings/billing");
}
