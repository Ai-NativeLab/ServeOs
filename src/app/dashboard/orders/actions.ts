"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { requireOrdersPermission } from "../orders-permission";
import { domainErrorValue } from "../action-errors";
import { headersFingerprint } from "@/server/audit/fingerprint";
import { orderStatusEnum, type OrderStatus } from "@/server/ordering/schema";
import { bulkTransitionStatus, type BulkTransitionResult } from "@/server/ordering/bulk";

/**
 * Bulk status change from the order list. Same permission as the single
 * transition (`orders:manage`) — it IS the single transition, once per order.
 *
 * Returns the per-order outcome rather than throwing on a refusal: a batch in
 * which three of fifty orders could not move is a normal result the user has
 * to read, not an error.
 */
export async function bulkTransitionAction(
  orderIds: string[], to: OrderStatus, reason?: string,
): Promise<{ result: BulkTransitionResult } | { error: string }> {
  // First, before looking at the arguments: an unauthorised caller learns
  // nothing about what would have been valid.
  const { tenantId, user } = await requireOrdersPermission();
  if (!(orderStatusEnum.enumValues as readonly string[]).includes(to)) return { error: "Unknown order status" };
  if (!Array.isArray(orderIds) || orderIds.length === 0) return { error: "Select at least one order" };
  if (!orderIds.every((id) => typeof id === "string")) return { error: "Select at least one order" };
  try {
    const result = await bulkTransitionStatus(
      tenantId, orderIds, to, user.id, reason?.trim().slice(0, 200) || undefined,
      { fingerprint: headersFingerprint(await headers()) },
    );
    revalidatePath("/dashboard/orders");
    return { result };
  } catch (e) {
    return domainErrorValue(e);
  }
}
