"use server";
import { revalidatePath } from "next/cache";
import { requireOrdersPermission } from "../orders-permission";
import { domainErrorValue } from "../action-errors";
import { actionAudit } from "@/server/audit/action-context";
import { sendManyToCourier, type BulkSendResult } from "@/server/shipping/couriers/send";
import { isCourierCode } from "@/server/shipping/couriers/types";

export type BulkSendState = { result?: BulkSendResult; error?: string } | null;

/** Bulk send from the orders list: each order independently; refusals come back listed. */
export async function bulkSendToCourierAction(_prev: BulkSendState, formData: FormData): Promise<BulkSendState> {
  const ctx = await requireOrdersPermission();
  const courier = String(formData.get("courier") ?? "");
  if (!isCourierCode(courier)) return { error: "Choose a courier" };
  const ids = formData.getAll("orderId").map(String).filter(Boolean);
  if (ids.length === 0) return { error: "Select at least one order" };
  try {
    const result = await sendManyToCourier(ctx.tenantId, ids, courier, await actionAudit(ctx));
    revalidatePath("/dashboard/orders");
    return { result };
  } catch (e) {
    return domainErrorValue(e);
  }
}
