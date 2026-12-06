import { and, desc, eq, gt, inArray } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { users, roles, userRoles } from "@/server/auth/schema";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { ROLE_PERMISSIONS, type RoleKey } from "@/server/rbac/permissions";
import { activePushProvider } from "./config";
import { InvalidPushSubscriptionError } from "./errors";
import { PushSubscriptionGoneError, type PushMessage, type PushProvider } from "./provider";
import { orders } from "@/server/ordering/schema";
import type { AlertFeed } from "@/lib/order-alerts";
import { pushSubscriptions } from "./schema";

export { InvalidPushSubscriptionError } from "./errors";

function auditCtx(tenantId: string, userId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? userId, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

/** What `PushSubscription.toJSON()` yields in the browser. */
export type PushSubscriptionInput = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string | null;
};

const MAX_ENDPOINT_LENGTH = 2048;

function validated(input: PushSubscriptionInput): PushSubscriptionInput {
  const endpoint = typeof input?.endpoint === "string" ? input.endpoint.trim() : "";
  let url: URL | null = null;
  try { url = new URL(endpoint); } catch { /* handled below */ }
  // The server will POST to this URL on every order, so it must be a real
  // push-service address: https only, never something a caller could aim at
  // an internal host over plain http.
  if (!url || url.protocol !== "https:" || endpoint.length > MAX_ENDPOINT_LENGTH) {
    throw new InvalidPushSubscriptionError("endpoint must be an https URL");
  }
  const p256dh = typeof input.keys?.p256dh === "string" ? input.keys.p256dh.trim() : "";
  const auth = typeof input.keys?.auth === "string" ? input.keys.auth.trim() : "";
  if (!p256dh || !auth) throw new InvalidPushSubscriptionError("missing encryption keys");
  return { endpoint, keys: { p256dh, auth }, userAgent: input.userAgent?.slice(0, 300) ?? null };
}

/**
 * Registers this browser for the signed-in user. Idempotent per browser: the
 * endpoint is the device's identity, so subscribing again — after a key
 * rotation, or as a different staff member on a shared machine — replaces the
 * row rather than adding one.
 */
export async function savePushSubscription(
  tenantId: string, userId: string, input: PushSubscriptionInput, audit?: AuditActorInput,
): Promise<void> {
  const sub = validated(input);
  await withTenant(tenantId, async (tx) => {
    const values = {
      tenantId, userId, endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh, auth: sub.keys.auth, userAgent: sub.userAgent ?? null,
    };
    const [row] = await tx.insert(pushSubscriptions).values(values)
      .onConflictDoUpdate({
        target: [pushSubscriptions.tenantId, pushSubscriptions.endpoint],
        set: { userId, p256dh: values.p256dh, auth: values.auth, userAgent: values.userAgent },
      })
      .returning({ id: pushSubscriptions.id });
    await recordAuditEvent(auditCtx(tenantId, userId, audit), {
      action: "push.subscribed", entityType: "push_subscription", entityId: row.id,
      summary: "Device subscribed to new-order push notifications",
      metadata: { userId, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType ?? "user",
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
      .where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)))
      .returning({ id: pushSubscriptions.id });
    if (removed.length === 0) return;
    await recordAuditEvent(auditCtx(tenantId, userId, audit), {
      action: "push.unsubscribed", entityType: "push_subscription", entityId: removed[0].id,
      summary: "Device unsubscribed from new-order push notifications",
      metadata: { userId, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType ?? "user",
    }, tx);
  });
}

/** The user's own switch for the in-dashboard sound and browser notification. */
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

export type PlacedOrderAlert = {
  orderId: string;
  orderNumber: number;
  customerName: string;
  total: string;
  fulfillmentType: "pickup" | "delivery";
};

export function orderPlacedMessage(order: PlacedOrderAlert): PushMessage {
  const type = order.fulfillmentType === "delivery" ? "Delivery" : "Pickup";
  return {
    title: `New order #${order.orderNumber}`,
    body: `${order.customerName} · ${type} · ${order.total}`,
    url: `/dashboard/orders/${order.orderId}`,
    // One notification per order: a re-delivered push replaces, never stacks.
    tag: `order-${order.orderId}`,
  };
}

/** Whoever may work an order may be told about one. Subscribing is opt-in per
 *  device, so this decides who is ELIGIBLE, not who is bothered. */
const ORDER_ROLES = (Object.keys(ROLE_PERMISSIONS) as RoleKey[])
  .filter((r) => ROLE_PERMISSIONS[r].includes("orders:manage"));

/** The whole fan-out may cost the placing request this much and no more. */
const FANOUT_TIMEOUT_MS = 3_000;

export type PushFanoutResult = { sent: number; pruned: number; failed: number };

/**
 * Pushes "new order" to every subscribed device of the tenant's active
 * order-handling staff. Call AFTER the order's transaction commits, like
 * publishTenantEvent — this is the network half, and it goes straight to the
 * push service: it does not wait on the email outbox or its worker.
 *
 * Never throws and never blocks for long: with no provider (VAPID keys absent)
 * it returns before touching the database; a slow push service is abandoned
 * at FANOUT_TIMEOUT_MS; a dead subscription is deleted; anything else is
 * counted and left for the next order.
 */
export async function sendOrderPlacedPush(
  tenantId: string,
  order: PlacedOrderAlert,
  provider: PushProvider | null = activePushProvider(),
): Promise<PushFanoutResult> {
  const result: PushFanoutResult = { sent: 0, pruned: 0, failed: 0 };
  if (!provider) return result;
  try {
    const targets = await withTenant(tenantId, (tx) =>
      tx.selectDistinct({
        id: pushSubscriptions.id, endpoint: pushSubscriptions.endpoint,
        p256dh: pushSubscriptions.p256dh, auth: pushSubscriptions.auth,
      })
        .from(pushSubscriptions)
        .innerJoin(users, eq(users.id, pushSubscriptions.userId))
        .innerJoin(userRoles, eq(userRoles.userId, users.id))
        .innerJoin(roles, eq(roles.id, userRoles.roleId))
        .where(and(eq(users.tenantId, tenantId), eq(users.status, "active"), inArray(roles.key, ORDER_ROLES))),
    );
    if (targets.length === 0) return result;

    const message = orderPlacedMessage(order);
    const gone: string[] = [];
    const fanout = Promise.all(targets.map(async (t) => {
      try {
        await provider.send(t, message);
        result.sent++;
      } catch (e) {
        if (e instanceof PushSubscriptionGoneError) gone.push(t.id);
        else result.failed++;
      }
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      fanout,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, FANOUT_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);

    if (gone.length > 0) result.pruned = await pruneSubscriptions(tenantId, gone);
  } catch {
    /* deliberately swallowed — an order must never fail because a push did */
  }
  return result;
}

async function pruneSubscriptions(tenantId: string, ids: string[]): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const removed = await tx.delete(pushSubscriptions).where(inArray(pushSubscriptions.id, ids))
      .returning({ id: pushSubscriptions.id });
    for (const r of removed) {
      await recordAuditEvent({ tenantId, actorUserId: null, fingerprint: emptyFingerprint() }, {
        action: "push.subscription_pruned", entityType: "push_subscription", entityId: r.id,
        summary: "Push subscription removed — the push service reported it gone",
        actorType: "system",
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
      id: orders.id, orderNumber: orders.orderNumber, customerName: orders.customerName,
      total: orders.total, fulfillmentType: orders.fulfillmentType,
    })
      .from(orders)
      .where(and(eq(orders.tenantId, tenantId), inArray(orders.channel, ["web", "whatsapp"]), gt(orders.placedAt, from)))
      .orderBy(desc(orders.placedAt))
      .limit(FEED_LIMIT),
  );
  return { orders: rows, cursor: now.toISOString() };
}
