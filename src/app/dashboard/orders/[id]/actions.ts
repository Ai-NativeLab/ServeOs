"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { requireOrdersPermission } from "../../orders-permission";
import { domainErrorValue } from "../../action-errors";
import { transitionStatus, markPaid } from "@/server/ordering/service";
import { headersFingerprint } from "@/server/audit/fingerprint";
import type { OrderStatus } from "@/server/ordering/schema";
import { requireLoyaltyPermission } from "../../loyalty-permission";
import { returnWebOrderLoyalty } from "@/server/loyalty/service";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";

export async function transitionOrderAction(orderId: string, to: OrderStatus, reason?: string) {
  try {
    const { tenantId, user } = await requireOrdersPermission();
    await transitionStatus(tenantId, orderId, to, user.id, reason, { fingerprint: headersFingerprint(await headers()) });
    revalidatePath(`/dashboard/orders/${orderId}`);
    revalidatePath("/dashboard/orders");
  } catch (e) {
    // #165/#187 C5: PaymentNotVerifiedError (and every other domain refusal)
    // must reach the kitchen as a readable message — never as the crash toast.
    return domainErrorValue(e);
  }
}

export async function markPaidAction(orderId: string) {
  try {
    const { tenantId, user } = await requireOrdersPermission();
    await markPaid(tenantId, orderId, user.id, { fingerprint: headersFingerprint(await headers()) });
    revalidatePath(`/dashboard/orders/${orderId}`);
  } catch (e) {
    return domainErrorValue(e);
  }
}

/**
 * "Return credit/points to the customer" for a cancelled, rejected or returned
 * web order (G13 review #4) — web orders have no refund path in this base.
 * `loyalty:manage`, reason required; the service writes the ledger entries
 * linked to the order and the audit event.
 */
export async function returnOrderLoyaltyAction(orderId: string, formData: FormData) {
  try {
    const ctx = await requireLoyaltyPermission();
    await returnWebOrderLoyalty({
      tenantId: ctx.tenantId, actorUserId: ctx.user.id,
      permissions: ctx.roleKeys.flatMap((rk) => ROLE_PERMISSIONS[rk] ?? []),
      fingerprint: headersFingerprint(await headers()),
    }, orderId, String(formData.get("reason") ?? ""));
    revalidatePath(`/dashboard/orders/${orderId}`);
  } catch (e) {
    return domainErrorValue(e);
  }
}
