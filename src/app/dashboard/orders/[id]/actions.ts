"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { requireOrdersPermission } from "../../orders-permission";
import { domainErrorValue } from "../../action-errors";
import { transitionStatus, markPaid } from "@/server/ordering/service";
import { recordBalancePayment, type RecordBalanceInput } from "@/server/payments/deposits";
import { headersFingerprint } from "@/server/audit/fingerprint";
import type { OrderStatus } from "@/server/ordering/schema";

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
 * #232: records the balance of a deposit order — the amount is the server's,
 * never the form's. Same permission as "mark paid" (`orders:manage`).
 */
export async function recordBalanceAction(orderId: string, formData: FormData) {
  try {
    const { tenantId, user } = await requireOrdersPermission();
    // Validated by the service: an unknown value (or plain cash) is refused there, never coerced here.
    await recordBalancePayment({ tenantId, userId: user.id, fingerprint: headersFingerprint(await headers()) }, {
      orderId,
      collectedVia: String(formData.get("collectedVia") ?? "") as RecordBalanceInput["collectedVia"],
      reference: String(formData.get("reference") ?? ""),
      clientPaymentId: String(formData.get("clientPaymentId") ?? ""),
    });
    revalidatePath(`/dashboard/orders/${orderId}`);
    revalidatePath("/dashboard/orders");
  } catch (e) {
    return domainErrorValue(e);
  }
}
