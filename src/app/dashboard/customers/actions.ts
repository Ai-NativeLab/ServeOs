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
 * the message.
 */
export async function setCustomerStatusAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireCustomersPermission();
  const customerId = String(formData.get("customerId") ?? "");
  const status = String(formData.get("status") ?? "");
  if (status !== "active" && status !== "disabled") return { error: "Unknown status" };

  try {
    await setCustomerStatus(ctx.tenantId, customerId, status, await actionAudit(ctx));
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Could not update the customer." };
  }
  revalidatePath("/dashboard/customers");
  revalidatePath(`/dashboard/customers/${customerId}`);
}
