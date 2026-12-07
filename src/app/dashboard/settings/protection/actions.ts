"use server";
import { revalidatePath } from "next/cache";
import { requireCustomersPermission } from "../../customers-permission";
import { blockPhone, unblockPhone, setOrderProtection, OrderProtectionConfigError } from "@/server/risk";
import { actionAudit } from "@/server/audit/action-context";

const PATH = "/dashboard/settings/protection";

/** Blocks a number (G6, #236). From this screen or from an order page. Audited by the service. */
export async function blockPhoneAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireCustomersPermission();
  try {
    await blockPhone(ctx.tenantId, {
      phone: String(formData.get("phone") ?? ""),
      note: formData.get("note") ? String(formData.get("note")) : null,
    }, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof OrderProtectionConfigError) return { error: e.message };
    throw e;
  }
  revalidatePath(PATH);
  const orderId = formData.get("orderId");
  if (typeof orderId === "string" && orderId) revalidatePath(`/dashboard/orders/${orderId}`);
}

export async function unblockPhoneAction(id: string, orderId?: string): Promise<void | { error: string }> {
  const ctx = await requireCustomersPermission();
  try {
    await unblockPhone(ctx.tenantId, id, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof OrderProtectionConfigError) return { error: e.message };
    throw e;
  }
  revalidatePath(PATH);
  if (orderId) revalidatePath(`/dashboard/orders/${orderId}`);
}

/** Saves the order-protection settings (G6, #236). Validated and audited by the service. */
export async function saveOrderProtectionAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireCustomersPermission();
  const limitOn = formData.get("limitOn") === "on";
  const limit = Number(formData.get("maxOrdersPerPhonePerDay"));
  try {
    await setOrderProtection(ctx.tenantId, {
      maxOrdersPerPhonePerDay: limitOn ? limit : null,
      phoneConfirmation: formData.get("phoneConfirmation") === "on",
      botCheck: formData.get("botCheck") === "on",
      minSecondsOnPage: Number(formData.get("minSecondsOnPage")),
    }, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof OrderProtectionConfigError) return { error: e.message };
    throw e;
  }
  revalidatePath(PATH);
}
