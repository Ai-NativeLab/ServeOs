"use server";
import { revalidatePath } from "next/cache";
import { requireOrdersPermission } from "../../orders-permission";
import { authorize } from "@/server/rbac/authorize";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { getOrder } from "@/server/ordering/service";
import { issueRefund, type RefundInput } from "@/server/pos/refund";
import { LoyaltyUnavailableError, RefundLoyaltySplitError } from "@/server/loyalty/errors";
import { domainErrorValue } from "../../action-errors";

export async function issueRefundAction(input: RefundInput) {
  const { tenantId, user, roleKeys } = await requireOrdersPermission();
  authorize(roleKeys, "pos:refund"); // owner + manager hold it; dashboard needs no grant token
  const permissions = roleKeys.flatMap((rk) => ROLE_PERMISSIONS[rk] ?? []);
  // Branch attribution comes from the order we loaded, never from the client —
  // a caller could otherwise attribute a refund to another tenant's branch.
  const order = await getOrder(tenantId, input.orderId);
  try {
    await issueRefund({ tenantId, branchId: order.branchId, actorUserId: user.id, permissions }, input);
  } catch (e) {
    // The loyalty refusals are operator feedback the form shows inline (a
    // missing phone for store credit, the credit/points share a sale paid
    // with). Everything else keeps its original path to the toast/boundary.
    if (e instanceof LoyaltyUnavailableError || e instanceof RefundLoyaltySplitError) return domainErrorValue(e);
    throw e;
  }
  revalidatePath(`/dashboard/orders/${input.orderId}`);
  return { ok: true as const };
}
