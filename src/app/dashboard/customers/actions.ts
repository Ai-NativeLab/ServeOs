"use server";
import { revalidatePath } from "next/cache";
import { requireCustomersPermission } from "../customers-permission";
import { actionAudit } from "@/server/audit/action-context";
import { setCustomerStatus, setTradeApproval } from "@/server/customers";

export async function setTradeApprovalAction(
  _prev: { error?: string } | undefined,
  formData: FormData,
): Promise<{ error?: string }> {
  const ctx = await requireCustomersPermission();
  const customerId = String(formData.get("customerId") ?? "");
  const approved = formData.get("approved") === "true";
  const discountPercent = approved ? Number(formData.get("discountPercent") ?? 0) : undefined;

  try {
    await setTradeApproval(ctx.tenantId, customerId, { approved, discountPercent }, await actionAudit(ctx));
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Could not update trade account." };
  }
  revalidatePath("/dashboard/customers");
  return {};
}

/**
 * Disable a registered customer (they are signed out and cannot sign back in)
 * or enable them again. Gated by `customers:manage` and audited under the
 * staff member. Returns `{ error }` rather than throwing so the form can show
 * a message — one of a fixed set, never an exception's own text.
 */
export async function setCustomerStatusAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireCustomersPermission();
  const customerId = String(formData.get("customerId") ?? "");
  const status = String(formData.get("status") ?? "");
  if (status !== "active" && status !== "disabled") return { error: "Unknown status" };

  try {
    await setCustomerStatus(ctx.tenantId, customerId, status, await actionAudit(ctx));
  } catch (e) {
    // Only a message this action knows to be safe reaches the browser. Anything
    // else — a database error, say — is logged here and answered generically.
    if (e instanceof Error && e.message === "Customer not found") return { error: "Customer not found" };
    console.error("[customers] could not change a customer's status", e);
    return { error: "Could not update the customer. Please try again." };
  }
  revalidatePath("/dashboard/customers");
  revalidatePath(`/dashboard/customers/${customerId}`);
}
