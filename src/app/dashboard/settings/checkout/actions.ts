"use server";
import { revalidatePath } from "next/cache";
import { requireFulfillmentPermission } from "../fulfillment-permission";
import { saveCheckoutField, moveCheckoutField, CheckoutFieldConfigError } from "@/server/checkout-config";
import { actionAudit } from "@/server/audit/action-context";

const PATH = "/dashboard/settings/checkout";

/** Saves one field's toggles, labels and placeholders. Audited by the service. */
export async function saveCheckoutFieldAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireFulfillmentPermission();
  const str = (k: string) => (formData.get(k) === null ? null : String(formData.get(k)));
  try {
    await saveCheckoutField(ctx.tenantId, {
      key: String(formData.get("key") ?? ""),
      active: formData.get("active") === "on",
      required: formData.get("required") === "on",
      receiptEmail: formData.get("receiptEmail") === "on",
      labelEn: str("labelEn"), labelAr: str("labelAr"),
      placeholderEn: str("placeholderEn"), placeholderAr: str("placeholderAr"),
    }, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof CheckoutFieldConfigError) return { error: e.message };
    throw e;
  }
  revalidatePath(PATH);
}

export async function moveCheckoutFieldAction(key: string, direction: "up" | "down"): Promise<void | { error: string }> {
  const ctx = await requireFulfillmentPermission();
  try {
    await moveCheckoutField(ctx.tenantId, key, direction === "up" ? "up" : "down", await actionAudit(ctx));
  } catch (e) {
    if (e instanceof CheckoutFieldConfigError) return { error: e.message };
    throw e;
  }
  revalidatePath(PATH);
}
