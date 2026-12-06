"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { requireOrdersPermission } from "./orders-permission";
import { domainErrorValue } from "./action-errors";
import { actionAudit } from "@/server/audit/action-context";
import {
  savePushSubscription, removePushSubscription, setOrderAlertsEnabled, type PushSubscriptionInput,
} from "@/server/order-alerts";

/** The signed-in user's own switch for in-dashboard new-order alerts. */
export async function setOrderAlertsEnabledAction(enabled: boolean): Promise<void> {
  const ctx = await requireOrdersPermission();
  await setOrderAlertsEnabled(ctx.tenantId, ctx.user.id, enabled === true, await actionAudit(ctx));
  // The shell reads the switch in the dashboard layout.
  revalidatePath("/dashboard", "layout");
}

/** Registers THIS browser for web push, for the signed-in user. */
export async function subscribePushAction(subscription: PushSubscriptionInput): Promise<void | { error: string }> {
  const ctx = await requireOrdersPermission();
  try {
    await savePushSubscription(
      ctx.tenantId, ctx.user.id,
      { endpoint: subscription?.endpoint, keys: subscription?.keys, userAgent: (await headers()).get("user-agent") },
      await actionAudit(ctx),
    );
  } catch (e) {
    return domainErrorValue(e);
  }
}

export async function unsubscribePushAction(endpoint: string): Promise<void> {
  const ctx = await requireOrdersPermission();
  await removePushSubscription(ctx.tenantId, ctx.user.id, String(endpoint), await actionAudit(ctx));
}
