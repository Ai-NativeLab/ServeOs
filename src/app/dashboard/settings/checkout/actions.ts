"use server";
import { revalidatePath } from "next/cache";
import { requireFulfillmentPermission } from "../fulfillment-permission";
import { saveCheckoutField, moveCheckoutField, CheckoutFieldConfigError } from "@/server/checkout-config";
import { actionAudit } from "@/server/audit/action-context";
import { setMissedOrderFollowUpMinutes } from "@/server/tenancy/settings";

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

/** G5 (#228): minutes after a missed checkout before the WhatsApp follow-up. */
export async function setFollowUpDelayAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireFulfillmentPermission();
  const minutes = Number(formData.get("minutes"));
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) return { error: "Enter a whole number of minutes from 0 to 1440" };
  await setMissedOrderFollowUpMinutes(ctx.tenantId, minutes, await actionAudit(ctx));
  revalidatePath(PATH);
}
