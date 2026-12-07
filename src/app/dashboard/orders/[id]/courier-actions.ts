"use server";
import { revalidatePath } from "next/cache";
import { requireOrdersPermission } from "../../orders-permission";
import { domainErrorValue } from "../../action-errors";
import { actionAudit } from "@/server/audit/action-context";
import { sendToCourier, cancelShipmentAndOrder } from "@/server/shipping/couriers/send";
import { isCourierCode } from "@/server/shipping/couriers/types";

/** Sends one order to the chosen courier; the COD amount comes from the server's order total, never the form. */
export async function sendToCourierAction(orderId: string, formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireOrdersPermission();
  const courier = String(formData.get("courier") ?? "");
  if (!isCourierCode(courier)) return { error: "Choose a courier" };
  try {
    await sendToCourier(ctx.tenantId, orderId, courier, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(`/dashboard/orders/${orderId}`);
  revalidatePath("/dashboard/orders");
}

export async function cancelShipmentAction(orderId: string): Promise<void | { error: string }> {
  const ctx = await requireOrdersPermission();
  try {
    await cancelShipmentAndOrder(ctx.tenantId, orderId, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(`/dashboard/orders/${orderId}`);
  revalidatePath("/dashboard/orders");
}

/**
 * The courier account behind this shipment is disconnected: close the
 * shipment and cancel the order in ServeOS only. The confirmation dialog is
 * the merchant's statement that they cancel it at the courier themselves.
 */
export async function cancelShipmentLocallyAction(orderId: string): Promise<void | { error: string }> {
  const ctx = await requireOrdersPermission();
  try {
    await cancelShipmentAndOrder(ctx.tenantId, orderId, await actionAudit(ctx), {}, { localOnly: true, confirmedAtCourier: true });
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(`/dashboard/orders/${orderId}`);
  revalidatePath("/dashboard/orders");
}
