import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users, roles, userRoles, sessions } from "@/server/auth/schema";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { can } from "@/server/rbac/authorize";
import type { RoleKey } from "@/server/rbac/permissions";
import { redactedCause } from "@/lib/redacted-cause";
import { activePushProvider, vapidPublicKey } from "./config";
import { InvalidPushSubscriptionError } from "./errors";
import {
  PushCredentialsRejectedError, PushSubscriptionGoneError, type PushMessage, type PushProvider,
} from "./provider";
import { orders } from "@/server/ordering/schema";
import type { AlertFeed } from "@/lib/order-alerts";
import { pushSubscriptions } from "./schema";

export { InvalidPushSubscriptionError } from "./errors";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function auditCtx(tenantId: string, userId: string | null, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? userId, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

/** What `PushSubscription.toJSON()` yields in the browser. */
export type PushSubscriptionInput = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string | null;
  /** The VAPID public key the browser subscribed with. Defaults to the
   *  server's current one. */
  applicationServerKey?: string | null;
};

/** The session a device is being used under, and who is acting. */
export type DeviceContext = { sessionToken?: string | null; audit?: AuditActorInput };

const MAX_ENDPOINT_LENGTH = 2048;

/** A person has a handful of browsers, not dozens. Past this, the device
 *  subscribed longest ago is retired to make room — a forgotten browser is a
 *  likelier explanation for an eleventh row than an eleventh device in use. */
export const MAX_SUBSCRIPTIONS_PER_USER = 10;

function validEndpoint(raw: unknown): string {
  const endpoint = typeof raw === "string" ? raw.trim() : "";
  let url: URL | null = null;
  try { url = new URL(endpoint); } catch { /* handled below */ }
  // The server will POST to this URL on every order, so it must be a real
  // push-service address: https only, never something a caller could aim at
  // an internal host over plain http.
  if (!url || url.protocol !== "https:" || endpoint.length > MAX_ENDPOINT_LENGTH) {
    throw new InvalidPushSubscriptionError("endpoint must be an https URL");
  }
  return endpoint;
}

function validated(input: PushSubscriptionInput): PushSubscriptionInput {
  const endpoint = validEndpoint(input?.endpoint);
  const p256dh = typeof input.keys?.p256dh === "string" ? input.keys.p256dh.trim() : "";
  const auth = typeof input.keys?.auth === "string" ? input.keys.auth.trim() : "";
  if (!p256dh || !auth) throw new InvalidPushSubscriptionError("missing encryption keys");
  const key = typeof input.applicationServerKey === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(input.applicationServerKey)
    ? input.applicationServerKey
    : vapidPublicKey();
  return { endpoint, keys: { p256dh, auth }, userAgent: input.userAgent?.slice(0, 300) ?? null, applicationServerKey: key };
}

/** SHA-256 of a session token. The table stores this, never the token. */
function sessionHashOf(token: string | null | undefined): string | null {
  return token ? createHash("sha256").update(token).digest("hex") : null;
}

/**
 * Declares, for the rest of this transaction, that the caller holds `endpoint`.
 * The table's RLS policy (drizzle/0057) then also exposes the ONE row with that
 * exact endpoint, whichever tenant it sits in — the only cross-tenant reach in
 * this module, and only as wide as a single unguessable URL the caller already
 * possesses. Writes are still pinned to the caller's own tenant by WITH CHECK.
 */
async function presentEndpoint(tx: Tx, endpoint: string): Promise<void> {
  await tx.execute(sql`select set_config('app.push_endpoint', ${endpoint}, true)`);
}

/**
 * Registers this browser for the signed-in user.
 *
 * One endpoint, one row, across every tenant: the browser hands back the same
 * endpoint whoever is signed in, so subscribing TAKES the row over — from an
 * earlier user of a shared machine, and from another tenant entirely. Without
 * that, the previous tenant's orders would keep arriving on a device now used
 * by someone else's staff.
 */
export async function savePushSubscription(
  tenantId: string, userId: string, input: PushSubscriptionInput, device: DeviceContext = {},
): Promise<void> {
  const sub = validated(input);
  const sessionHash = sessionHashOf(device.sessionToken);
  await withTenant(tenantId, async (tx) => {
    await presentEndpoint(tx, sub.endpoint);
    const values = {
      tenantId, userId, endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh, auth: sub.keys.auth, userAgent: sub.userAgent ?? null, sessionHash,
      applicationServerKey: sub.applicationServerKey ?? null,
    };
    const [row] = await tx.insert(pushSubscriptions).values(values)
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        // tenantId included: this is the takeover. createdAt restarts so the
        // per-user cap below retires the device subscribed longest ago.
        set: { ...values, createdAt: new Date() },
      })
      .returning({ id: pushSubscriptions.id });

    // Cap: keep the newest MAX_SUBSCRIPTIONS_PER_USER of this user's devices.
    const mine = await tx.select({ id: pushSubscriptions.id }).from(pushSubscriptions)
      .where(and(eq(pushSubscriptions.tenantId, tenantId), eq(pushSubscriptions.userId, userId), ne(pushSubscriptions.id, row.id)))
      .orderBy(asc(pushSubscriptions.createdAt));
    const surplus = mine.slice(0, Math.max(0, mine.length - (MAX_SUBSCRIPTIONS_PER_USER - 1))).map((r) => r.id);
    if (surplus.length > 0) await tx.delete(pushSubscriptions).where(inArray(pushSubscriptions.id, surplus));

    await recordAuditEvent(auditCtx(tenantId, userId, device.audit), {
      action: "push.subscribed", entityType: "push_subscription", entityId: row.id,
      summary: "Device subscribed to new-order push notifications",
      metadata: { userId, retiredOlderDevices: surplus.length, roleKey: device.audit?.roleKey ?? null },
      actorType: device.audit?.actorType ?? "user",
    }, tx);
  });
}

/** Removes the caller's OWN device. Someone else's endpoint is a no-op, not an
 *  error: the browser has already unsubscribed by the time this runs. */
export async function removePushSubscription(
  tenantId: string, userId: string, endpoint: string, audit?: AuditActorInput,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const removed = await tx.delete(pushSubscriptions)
      .where(and(eq(pushSubscriptions.tenantId, tenantId), eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)))
      .returning({ id: pushSubscriptions.id });
    if (removed.length === 0) return;
    await recordAuditEvent(auditCtx(tenantId, userId, audit), {
      action: "push.unsubscribed", entityType: "push_subscription", entityId: removed[0].id,
      summary: "Device unsubscribed from new-order push notifications",
      metadata: { userId, reason: "user", roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType ?? "user",
    }, tx);
  });
}

/**
 * Sign-out: removes the device(s) this session subscribed. Keyed on the
 * session, not on anything the browser sends, so it works for a sign-out with
 * JavaScript disabled or a service worker that is gone — the push must stop
 * when the person leaves the device. Returns how many rows went.
 */
export async function removePushSubscriptionsForSession(
  tenantId: string, sessionToken: string, audit?: AuditActorInput,
): Promise<number> {
  const sessionHash = sessionHashOf(sessionToken);
  if (!sessionHash) return 0;
  return withTenant(tenantId, async (tx) => {
    const removed = await tx.delete(pushSubscriptions)
      .where(and(eq(pushSubscriptions.tenantId, tenantId), eq(pushSubscriptions.sessionHash, sessionHash)))
      .returning({ id: pushSubscriptions.id, userId: pushSubscriptions.userId });
    for (const r of removed) {
      await recordAuditEvent(auditCtx(tenantId, r.userId, audit), {
        action: "push.unsubscribed", entityType: "push_subscription", entityId: r.id,
        summary: "Device unsubscribed from new-order push notifications on sign-out",
        metadata: { userId: r.userId, reason: "sign_out", roleKey: audit?.roleKey ?? null },
        actorType: audit?.actorType ?? "user",
      }, tx);
    }
    return removed.length;
  });
}

/**
 * The dashboard asks this on load, with the endpoint the browser says it
 * holds: is push really on for THIS user in THIS tenant on this device?
 *
 * True only when the server's row for that endpoint is theirs. A row that
 * belongs to anyone else — a colleague who used the machine before, or another
 * tenant altogether — is deleted on the spot: the device is demonstrably in
 * other hands now, and its previous owner's orders must stop arriving on it.
 * The caller then sees "off" and may subscribe for themselves.
 *
 * When the row IS theirs it is re-bound to the current session (a silent
 * bookkeeping write, not a domain event), so that signing out of the session
 * actually using the device removes it.
 */
export async function reconcilePushSubscription(
  tenantId: string, userId: string, endpoint: string, device: DeviceContext = {},
): Promise<boolean> {
  let presented: string;
  try { presented = validEndpoint(endpoint); } catch { return false; }
  const sessionHash = sessionHashOf(device.sessionToken);
  return withTenant(tenantId, async (tx) => {
    await presentEndpoint(tx, presented);
    const [row] = await tx.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, presented)).limit(1);
    if (!row) return false;

    if (row.tenantId === tenantId && row.userId === userId) {
      if (sessionHash && row.sessionHash !== sessionHash) {
        await tx.update(pushSubscriptions).set({ sessionHash }).where(eq(pushSubscriptions.id, row.id));
      }
      return true;
    }

    await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.id, row.id));
    // Recorded in the ACTING tenant's chain (the only one this transaction may
    // write to) and deliberately without the previous tenant or user: a
    // foreign tenant's identifiers do not belong in this tenant's audit log.
    await recordAuditEvent(auditCtx(tenantId, userId, device.audit), {
      action: "push.subscription_released", entityType: "push_subscription", entityId: row.id,
      summary: "Released a push subscription left on this device by a previous user",
      metadata: { userId, sameTenant: row.tenantId === tenantId, roleKey: device.audit?.roleKey ?? null },
      actorType: device.audit?.actorType ?? "user",
    }, tx);
    return false;
  });
}

/**
 * The user's own switch for new-order alerts: the in-dashboard sound and
 * notification AND web push to their devices. Off means off everywhere; the
 * subscriptions are kept so switching back on needs no re-subscribe.
 */
export async function setOrderAlertsEnabled(
  tenantId: string, userId: string, enabled: boolean, audit?: AuditActorInput,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.update(users).set({ orderAlertsEnabled: enabled })
      .where(and(eq(users.id, userId), eq(users.tenantId, tenantId)));
    await recordAuditEvent(auditCtx(tenantId, userId, audit), {
      action: "user.order_alerts_changed", entityType: "user", entityId: userId,
      summary: `New-order alerts turned ${enabled ? "on" : "off"}`,
      metadata: { enabled, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType ?? "user",
    }, tx);
  });
}

/** Deliberately no customer name, phone or address: a push crosses a third
 *  party's service and lands on a lock screen. */
export type PlacedOrderAlert = {
  orderId: string;
  orderNumber: number;
  total: string;
  fulfillmentType: "pickup" | "delivery";
};

export function orderPlacedMessage(order: PlacedOrderAlert): PushMessage {
  const type = order.fulfillmentType === "delivery" ? "Delivery" : "Pickup";
  return {
    title: `New order #${order.orderNumber}`,
    body: `${type} · ${order.total}`,
    url: `/dashboard/orders/${order.orderId}`,
    // One notification per order: a re-delivered push replaces, never stacks.
    tag: `order-${order.orderId}`,
  };
}

/** The whole fan-out may run this long and no longer. */
const FANOUT_TIMEOUT_MS = 3_000;
/** Sends in flight at once. Bounded so that a credentials rejection can stop
 *  the fan-out with only a few requests spent, rather than after all of them. */
const FANOUT_CONCURRENCY = 4;

export type PushFanoutResult = {
  sent: number;
  /** Deleted: the push service says the subscription is gone (404/410). */
  pruned: number;
  /** Deleted: the user or the session behind it no longer qualifies. */
  revoked: number;
  failed: number;
  /** The push service refused our VAPID credentials (401/403). Nothing was
   *  deleted and the rest of the fan-out was skipped. */
  credentialsRejected: boolean;
};

/** Only the host: the full endpoint is a capability and never goes in a log. */
function pushHost(endpoint: string): string {
  try { return new URL(endpoint).host; } catch { return "unknown"; }
}

/**
 * Pushes "new order" to the subscribed devices of the tenant's order-handling
 * staff. Call AFTER the order's transaction commits. This is the network half
 * and goes straight to the push service: it does not wait on the email outbox
 * or its worker.
 *
 * Who receives is decided HERE, at send time, not when the device subscribed:
 *  - the user must still be active, in this tenant, and hold `orders:manage`;
 *  - the session the device is used under must still exist and be unexpired —
 *    push ends with the sign-in, whether by sign-out or by expiry;
 *    a row failing either test is DELETED, not just skipped;
 *  - a user who switched their alerts off is skipped and keeps their rows;
 *  - a row subscribed under an earlier VAPID key is skipped and kept: it
 *    cannot work until that browser re-subscribes, which the dashboard does
 *    the next time it is opened there.
 *
 * What the push service answers decides the rest:
 *  - 404/410: that subscription is gone — the row is deleted;
 *  - 401/403: OUR VAPID credentials were rejected. Nothing is deleted (a wrong
 *    key would otherwise wipe every device), an error naming the cause is
 *    logged once, and no further sends are started in this fan-out;
 *  - anything else: counted, logged, and the row kept for the next order.
 *
 * Never throws: with no provider (VAPID keys absent) it returns before
 * touching the database, and the whole fan-out is abandoned at
 * FANOUT_TIMEOUT_MS.
 */
export async function sendOrderPlacedPush(
  tenantId: string,
  order: PlacedOrderAlert,
  provider: PushProvider | null = activePushProvider(),
  currentKey: string | null = vapidPublicKey(),
): Promise<PushFanoutResult> {
  const result: PushFanoutResult = { sent: 0, pruned: 0, revoked: 0, failed: 0, credentialsRejected: false };
  if (!provider) return result;
  try {
    const { eligible, ineligibleUsers, endedSessions } = await withTenant(tenantId, (tx) =>
      partitionSubscriptions(tx, tenantId, currentKey));
    if (ineligibleUsers.length > 0) {
      result.revoked += await deleteSubscriptions(tenantId, ineligibleUsers, "push.subscription_revoked",
        "Push subscription removed — its user can no longer work orders here", { reason: "user_ineligible" });
    }
    if (endedSessions.length > 0) {
      result.revoked += await deleteSubscriptions(tenantId, endedSessions, "push.subscription_revoked",
        "Push subscription removed — the sign-in it belonged to has ended", { reason: "session_ended" });
    }
    if (eligible.length === 0) return result;

    const message = orderPlacedMessage(order);
    const gone: string[] = [];
    const queue = [...eligible];
    let attempted = 0;
    // Set by a credentials rejection, or by the timeout: no new send starts.
    let halted = false;
    let settled = false;

    const worker = async () => {
      while (!halted && queue.length > 0) {
        const t = queue.shift()!;
        attempted++;
        try {
          await provider.send(t, message);
          if (!settled) result.sent++;
        } catch (e) {
          if (settled) return;
          if (e instanceof PushCredentialsRejectedError) {
            if (!result.credentialsRejected) {
              result.credentialsRejected = true;
              console.error(
                `[order-alerts] VAPID credentials rejected by the push service (${e.statusCode}). `
                + "No subscription was removed and the rest of this fan-out was skipped. "
                + "Check that VAPID_PRIVATE_KEY matches VAPID_PUBLIC_KEY, and VAPID_SUBJECT.",
                { tenantId, orderId: order.orderId, host: pushHost(t.endpoint), status: e.statusCode, devices: eligible.length, attempted },
              );
            }
            halted = true;
          } else if (e instanceof PushSubscriptionGoneError) {
            gone.push(t.id);
          } else {
            result.failed++;
            console.error("[order-alerts] push send failed", {
              tenantId, orderId: order.orderId, host: pushHost(t.endpoint),
              status: (e as { statusCode?: unknown })?.statusCode ?? null, ...redactedCause(e),
            });
          }
        }
      }
    };
    const fanout = Promise.all(Array.from({ length: Math.min(FANOUT_CONCURRENCY, eligible.length) }, worker));

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      fanout.then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), FANOUT_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);
    halted = true;
    settled = true;
    if (timedOut) {
      console.error(`[order-alerts] push fan-out abandoned after ${FANOUT_TIMEOUT_MS}ms`, {
        tenantId, orderId: order.orderId, devices: eligible.length, attempted, sent: result.sent,
      });
    }

    if (gone.length > 0) {
      result.pruned = await deleteSubscriptions(tenantId, gone, "push.subscription_pruned",
        "Push subscription removed — the push service reports it gone", { reason: "gone" });
    }
  } catch (e) {
    // An order must never fail because a push did — but say that it did.
    console.error("[order-alerts] push fan-out failed", { tenantId, orderId: order.orderId, ...redactedCause(e) });
  }
  return result;
}

type Deliverable = { id: string; endpoint: string; p256dh: string; auth: string };

async function partitionSubscriptions(
  tx: Tx, tenantId: string, currentKey: string | null,
): Promise<{ eligible: Deliverable[]; ineligibleUsers: string[]; endedSessions: string[] }> {
  const rows = await tx.select({
    id: pushSubscriptions.id, endpoint: pushSubscriptions.endpoint,
    p256dh: pushSubscriptions.p256dh, auth: pushSubscriptions.auth,
    userId: pushSubscriptions.userId, applicationServerKey: pushSubscriptions.applicationServerKey,
    userTenantId: users.tenantId, status: users.status, alertsOn: users.orderAlertsEnabled,
    // The table holds only a SHA-256 of the session token, so the match is
    // made by hashing the candidate sessions — this user's own, which is a
    // handful of rows. Must be the SAME user's session, live and unexpired.
    sessionLive: sql<boolean>`exists (
      select 1 from ${sessions}
      where ${sessions.userId} = ${pushSubscriptions.userId}
        and ${sessions.expiresAt} > now()
        and encode(sha256(convert_to(${sessions.id}, 'UTF8')), 'hex') = ${pushSubscriptions.sessionHash}
    )`,
  })
    .from(pushSubscriptions)
    .innerJoin(users, eq(users.id, pushSubscriptions.userId))
    .where(eq(pushSubscriptions.tenantId, tenantId));
  if (rows.length === 0) return { eligible: [], ineligibleUsers: [], endedSessions: [] };

  const held = await tx.select({ userId: userRoles.userId, key: roles.key })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(eq(roles.tenantId, tenantId), inArray(userRoles.userId, [...new Set(rows.map((r) => r.userId))])));
  const rolesOf = new Map<string, RoleKey[]>();
  for (const h of held) rolesOf.set(h.userId, [...(rolesOf.get(h.userId) ?? []), h.key as RoleKey]);

  const eligible: Deliverable[] = [];
  const ineligibleUsers: string[] = [];
  const endedSessions: string[] = [];
  for (const r of rows) {
    const mayWorkOrders = r.userTenantId === tenantId && r.status === "active"
      && can(rolesOf.get(r.userId) ?? [], "orders:manage");
    if (!mayWorkOrders) { ineligibleUsers.push(r.id); continue; }
    if (!r.sessionLive) { endedSessions.push(r.id); continue; }
    if (!r.alertsOn) continue;
    // Subscribed under a different VAPID key: it cannot work, and trying would
    // only draw a 401/403 that looks like a credentials failure. Kept — the
    // dashboard re-subscribes that browser the next time it is opened there.
    if (currentKey && r.applicationServerKey && r.applicationServerKey !== currentKey) continue;
    eligible.push({ id: r.id, endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth });
  }
  return { eligible, ineligibleUsers, endedSessions };
}

async function deleteSubscriptions(
  tenantId: string, ids: string[], action: string, summary: string, metadata: Record<string, unknown>,
): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const removed = await tx.delete(pushSubscriptions)
      .where(and(eq(pushSubscriptions.tenantId, tenantId), inArray(pushSubscriptions.id, ids)))
      .returning({ id: pushSubscriptions.id });
    for (const r of removed) {
      await recordAuditEvent({ tenantId, actorUserId: null, fingerprint: emptyFingerprint() }, {
        action, entityType: "push_subscription", entityId: r.id, summary, metadata, actorType: "system",
      }, tx);
    }
    return removed.length;
  });
}

/**
 * How far behind the cursor the feed looks. `placed_at` is stamped when the
 * order's transaction STARTS, so an order can commit after a poll whose cursor
 * is already later than its timestamp; a strict "after the cursor" would lose
 * it forever. The listener dedupes by id (nextAlertState), which is what makes
 * re-sending this window harmless.
 */
const FEED_OVERLAP_MS = 60_000;
const FEED_LIMIT = 50;

/**
 * The dashboard shell's new-order feed: online (web / WhatsApp) orders placed
 * since `since`, plus the overlap window. With no cursor it returns just that
 * window — the caller's baseline of orders that already exist — and in every
 * case hands back the server's clock as the next cursor.
 */
export async function listNewOnlineOrders(tenantId: string, since: Date | null, now: Date = new Date()): Promise<AlertFeed> {
  const from = new Date((since ?? now).getTime() - FEED_OVERLAP_MS);
  const rows = await withTenant(tenantId, (tx) =>
    tx.select({
      id: orders.id, orderNumber: orders.orderNumber,
      total: orders.total, fulfillmentType: orders.fulfillmentType,
    })
      .from(orders)
      .where(and(eq(orders.tenantId, tenantId), inArray(orders.channel, ["web", "whatsapp"]), gt(orders.placedAt, from)))
      .orderBy(desc(orders.placedAt))
      .limit(FEED_LIMIT),
  );
  return { orders: rows, cursor: now.toISOString() };
}
