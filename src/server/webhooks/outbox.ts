import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { asc } from "drizzle-orm";
import { orders, orderItems, orderStatusEvents } from "@/server/ordering/schema";
import type { Product } from "@/server/catalog/schema";
import { serializeOrder, serializeProduct } from "@/server/public-api/serializers";
import { webhookDeliveries, webhookEndpoints, webhookEvents } from "./schema";

export const WEBHOOK_EVENT_TYPES = [
  "order.created",
  "order.status_changed",
  "order.paid",
  "order.refunded",
  "product.created",
  "product.updated",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
/** Sent only by "Send test event"; not subscribable. */
export const TEST_EVENT_TYPE = "webhook.test";

/**
 * THE OUTBOX WRITE. Runs on the caller's transaction — the order, status
 * change or product write it describes — so a rolled-back change never emits
 * and a committed one always has its deliveries.
 *
 * For a tenant with no active endpoint subscribed to `type` this is one
 * indexed SELECT and nothing else: `build` (which may load the order and its
 * items) is not even called. That is the "unchanged for tenants without
 * endpoints" guarantee. Disabled endpoints do not accumulate new events.
 */
export async function enqueueWebhookEvent(
  tx: Tx,
  tenantId: string,
  type: WebhookEventType,
  build: () => Promise<Record<string, unknown>>,
): Promise<string | null> {
  const targets = await tx.select({ id: webhookEndpoints.id }).from(webhookEndpoints).where(and(
    eq(webhookEndpoints.tenantId, tenantId),
    eq(webhookEndpoints.status, "active"),
    sql`${type} = ANY(${webhookEndpoints.events})`,
  ));
  if (targets.length === 0) return null;
  const [event] = await tx.insert(webhookEvents).values({ tenantId, type, payload: await build() }).returning({ id: webhookEvents.id });
  await tx.insert(webhookDeliveries).values(targets.map((t) => ({ tenantId, endpointId: t.id, eventId: event.id })));
  return event.id;
}

/** The `data` of an order event: the same shape as GET /orders/{id}, items and status_history included. */
export async function orderEventData(tx: Tx, orderId: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
  const history = await tx.select().from(orderStatusEvents).where(eq(orderStatusEvents.orderId, orderId)).orderBy(asc(orderStatusEvents.createdAt));
  return { order: serializeOrder(order, items, history), ...extra };
}

export function productEventData(p: Product): Record<string, unknown> {
  return { product: serializeProduct(p) };
}
