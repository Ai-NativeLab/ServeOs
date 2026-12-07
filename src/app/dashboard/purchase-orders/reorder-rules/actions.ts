"use server";

import { revalidatePath } from "next/cache";
import { requirePurchasingPermission, resolvePurchasingActor } from "../../purchasing-permission";
import { domainErrorValue } from "../../action-errors";
import {
  upsertReorderRule,
  checkReorder,
  type ReorderRuleInput,
} from "@/server/purchasing/reorder";

/** `branchId` is the branch the rule is for, chosen in the form. Absent, the
 *  rule is for the tenant's first branch (the only choice a one-branch tenant has). */
export type ReorderRuleFormData = ReorderRuleInput & { branchId?: string };

export async function upsertReorderRuleAction(
  data: ReorderRuleFormData,
): Promise<{ error: string } | { success: true }> {
  try {
    const ctx = await requirePurchasingPermission("purchasing:manage");
    if (!data.itemId) return { error: "Item is required" };
    if (!data.locationId) return { error: "Location is required" };
    if (typeof data.reorderPoint !== "number" || isNaN(data.reorderPoint) || data.reorderPoint < 0) {
      return { error: "Reorder point must be a non-negative number" };
    }
    if (typeof data.reorderQty !== "number" || isNaN(data.reorderQty) || data.reorderQty <= 0) {
      return { error: "Reorder quantity must be greater than 0" };
    }

    // The chosen branch is checked against the branches this user may act for;
    // the service then requires the location to be one of THAT branch's (#158).
    const actor = await resolvePurchasingActor(ctx, data.branchId || undefined);
    await upsertReorderRule(actor, {
      itemId: data.itemId,
      locationId: data.locationId,
      reorderPoint: data.reorderPoint,
      reorderQty: data.reorderQty,
      preferredSupplierId: data.preferredSupplierId || undefined,
    });

    revalidatePath("/dashboard/purchase-orders/reorder-rules");
    return { success: true };
  } catch (e) {
    return domainErrorValue(e);
  }
}

export async function runReorderCheckAction(): Promise<
  { error: string } | { success: true; triggered: number; draftsCreated: number }
> {
  try {
    const ctx = await requirePurchasingPermission("purchasing:manage");
    const actor = await resolvePurchasingActor(ctx);
    const result = await checkReorder(actor);

    revalidatePath("/dashboard/purchase-orders/reorder-rules");
    revalidatePath("/dashboard/purchase-orders");
    return { success: true, triggered: result.triggered, draftsCreated: result.draftsCreated };
  } catch (e) {
    return domainErrorValue(e);
  }
}
