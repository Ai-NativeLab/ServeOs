"use server";
import { revalidatePath } from "next/cache";
import { requireOrdersPermission } from "../../orders-permission";
import { authorize } from "@/server/rbac/authorize";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { getOrder } from "@/server/ordering/service";
import type { RefundInput } from "@/server/pos/refund";
import { PosRefundError } from "@/server/pos/errors";
import { refundOrder, voidGatewayPayment, resolveGatewayRefundAttempt, GatewayRefundError } from "@/server/payments/gateway/refunds";
import { requirePaymentGatewayPermission } from "../../payment-gateway-permission";
import { headers } from "next/headers";
import { headersFingerprint } from "@/server/audit/fingerprint";

/**
 * #49: every refund goes through `refundOrder`, which sends an online-paid
 * order's refund back through the store's gateway and records it only once the
 * gateway confirms. A refusal comes back as `{ error }` so the form can show
 * the actual reason (a thrown message is redacted in production).
 */
async function actorFor(orderId: string) {
  const { tenantId, user, roleKeys } = await requireOrdersPermission();
  authorize(roleKeys, "pos:refund"); // owner + manager hold it; dashboard needs no grant token
  const permissions = roleKeys.flatMap((rk) => ROLE_PERMISSIONS[rk] ?? []);
  // Branch attribution comes from the order we loaded, never from the client —
  // a caller could otherwise attribute a refund to another tenant's branch.
  const order = await getOrder(tenantId, orderId);
  return { tenantId, branchId: order.branchId, actorUserId: user.id, permissions };
}

function refusal(e: unknown): { error: string; code: string } {
  if (e instanceof GatewayRefundError) return { error: e.message, code: e.kind };
  if (e instanceof PosRefundError) return { error: e.message, code: "refused" };
  throw e;
}

export async function issueRefundAction(input: RefundInput): Promise<void | { error: string; code: string }> {
  try {
    await refundOrder(await actorFor(input.orderId), input);
  } catch (e) {
    return refusal(e);
  } finally {
    revalidatePath(`/dashboard/orders/${input.orderId}`);
  }
}

export async function voidOnlinePaymentAction(input: { orderId: string; clientRefundId: string }): Promise<void | { error: string; code: string }> {
  try {
    await voidGatewayPayment(await actorFor(input.orderId), { ...input, reasonCode: "other", reasonText: "Online card payment voided" });
  } catch (e) {
    return refusal(e);
  } finally {
    revalidatePath(`/dashboard/orders/${input.orderId}`);
  }
}

/**
 * #49 review: the owner (`payments:manage`) settles a refund whose outcome at
 * Paymob was unknown, after checking it in the Paymob dashboard. Audited in
 * the service as `payment.gateway_refund_resolved`.
 */
export async function resolveGatewayRefundAction(formData: FormData): Promise<void | { error: string }> {
  const orderId = String(formData.get("orderId") ?? "");
  try {
    const { tenantId, user } = await requirePaymentGatewayPermission();
    const outcome = formData.get("outcome") === "refunded" ? "refunded" : "not_refunded";
    await resolveGatewayRefundAttempt({ tenantId, userId: user.id, fingerprint: headersFingerprint(await headers()) }, String(formData.get("attemptId") ?? ""), outcome);
  } catch (e) {
    if (e instanceof GatewayRefundError || e instanceof PosRefundError) return { error: e.message };
    throw e;
  } finally {
    revalidatePath(`/dashboard/orders/${orderId}`);
  }
}
