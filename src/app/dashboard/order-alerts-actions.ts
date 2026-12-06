"use server";
import { cookies, headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { requireOrdersPermission } from "./orders-permission";
import { domainErrorValue } from "./action-errors";
import { actionAudit } from "@/server/audit/action-context";
import { SESSION_COOKIE } from "@/server/auth/current-user";
import {
  savePushSubscription, removePushSubscription, reconcilePushSubscription, setOrderAlertsEnabled,
  type PushSubscriptionInput,
} from "@/server/order-alerts";

/** The session this browser is signed in under — what a subscription is bound
 *  to, so that signing out of this device removes it. */
async function sessionToken(): Promise<string | null> {
  return (await cookies()).get(SESSION_COOKIE)?.value ?? null;
}

/** The signed-in user's own switch for new-order alerts — the dashboard sound
 *  and notification, and push to their devices. */
export async function setOrderAlertsEnabledAction(enabled: boolean): Promise<void> {
  const ctx = await requireOrdersPermission();
  await setOrderAlertsEnabled(ctx.tenantId, ctx.user.id, enabled === true, await actionAudit(ctx));
  // The shell reads the switch in the dashboard layout.
  revalidatePath("/dashboard", "layout");
}

/** Registers THIS browser for web push, for the signed-in user. Tenant and
 *  user come from the session only — never from the payload. */
export async function subscribePushAction(subscription: PushSubscriptionInput): Promise<void | { error: string }> {
  const ctx = await requireOrdersPermission();
  try {
    await savePushSubscription(
      ctx.tenantId, ctx.user.id,
      {
        endpoint: subscription?.endpoint, keys: subscription?.keys,
        applicationServerKey: subscription?.applicationServerKey,
        userAgent: (await headers()).get("user-agent"),
      },
      { sessionToken: await sessionToken(), audit: await actionAudit(ctx) },
    );
  } catch (e) {
    return domainErrorValue(e);
  }
}

/**
 * Asked by the dashboard on load, with the endpoint the browser holds: is push
 * on for THIS user in THIS tenant on this device? The browser's own answer is
 * not enough — it keeps its subscription across sign-outs and across tenants.
 * A row left on the device by someone else is released as a side effect (see
 * reconcilePushSubscription).
 */
export async function pushStatusAction(endpoint: string): Promise<boolean> {
  const ctx = await requireOrdersPermission();
  return reconcilePushSubscription(
    ctx.tenantId, ctx.user.id, String(endpoint),
    { sessionToken: await sessionToken(), audit: await actionAudit(ctx) },
  );
}

export async function unsubscribePushAction(endpoint: string): Promise<void> {
  const ctx = await requireOrdersPermission();
  await removePushSubscription(ctx.tenantId, ctx.user.id, String(endpoint), await actionAudit(ctx));
}
