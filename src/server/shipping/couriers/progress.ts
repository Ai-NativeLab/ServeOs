import { and, desc, eq, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { publishTenantEvent } from "@/server/realtime/publish";
import { enqueueStatusUpdate } from "@/server/whatsapp/status-updates";
import { orders, orderStatusEvents, type Order, type OrderStatus } from "@/server/ordering/schema";
import { canTransition } from "@/server/ordering/state-machine";
import { getTenantById } from "@/server/tenancy";
import { getCapabilities, type VerticalId } from "@/server/verticals";
import { shipments, shipmentEvents } from "./schema";
import { handleReturnedOrder } from "./returns";
import { cancelOrderWithShipment } from "./cancel";
import { clampEventTime } from "./time";
import type { CourierCode, CourierEvent, Milestone } from "./types";

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

/** Milestone → the order status it means (S6, D4). Null: the order does not move. */
export function orderStatusForMilestone(m: Milestone | null): OrderStatus | null {
  switch (m) {
    case "awaiting_pickup": return "awaiting_pickup";
    case "picked_up":
    case "in_transit":
    case "out_for_delivery":
    case "delivery_failed": return "in_delivery";
    case "delivered": return "delivered";
    case "returning": return "returning";
    case "returned": return "returned";
    case "cancelled": return "cancelled";
    default: return null;
  }
}

/**
 * Where a milestone takes an order that is in `current`. One special case
 * (review item 1): a courier "cancelled" once the parcel has been picked up
 * (`in_delivery`) cannot cancel the order — the goods are out of the store —
 * so it means the parcel is coming back: `returning`, and the shipment keeps
 * syncing until the courier reports it returned (which restocks).
 */
export function targetFor(m: Milestone | null, current: OrderStatus): OrderStatus | null {
  if (m === "cancelled" && current === "in_delivery") return "returning";
  return orderStatusForMilestone(m);
}

/** The path from the order's status to `target`; a return always passes through `returning`. */
function stepsTo(current: OrderStatus, target: OrderStatus): OrderStatus[] {
  if (target === "returned" && current !== "returning") return ["returning", "returned"];
  return [target];
}

/** Customer messages (D4), each once per shipment, on the existing channels. */
function customerMessageFor(m: Milestone | null): "shipped" | "out_for_delivery" | "delivered" | null {
  if (m === "picked_up" || m === "in_transit") return "shipped";
  if (m === "out_for_delivery") return "out_for_delivery";
  if (m === "delivered") return "delivered";
  return null;
}

export type EventOutcome = "duplicate" | "unknown_shipment" | "stale" | "applied" | "stored";

export type ApplyResult = { outcome: EventOutcome; orderId: string | null; orderStatus: OrderStatus | null };

/**
 * Stores one courier event and applies it — the single path for webhooks and
 * polls alike (D6). In one transaction, under a row lock on the shipment:
 *
 * 1. the raw event is inserted; a repeat of its dedupe key inserts nothing and
 *    the event is a `duplicate` (idempotent redelivery);
 * 2. an event for a tracking number this tenant does not own is stored with no
 *    shipment and changes nothing (`unknown_shipment`);
 * 3. an event older than the shipment's newest applied one is `stale`: stored,
 *    not applied — a late "in transit" never overwrites "delivered";
 * 4. otherwise the shipment takes the courier's raw status (shown raw when the
 *    milestone is null) and the order moves forward as far as the state machine
 *    allows. A move it does not allow is skipped, not forced (`stored`).
 */
export async function applyCourierEvent(tenantId: string, courier: CourierCode, incoming: CourierEvent, source: "webhook" | "poll" | "api"): Promise<ApplyResult> {
  // Review item 2: never 1970, never the far future — a forged or misread time
  // must not make the real events after it stale.
  const event: CourierEvent = { ...incoming, occurredAt: clampEventTime(incoming.occurredAt) };
  // Read BEFORE the transaction (pool-deadlock rule, see `issueRefund`): a
  // return restocks only for a vertical that keeps inventory.
  const tenant = await getTenantById(tenantId);
  const caps = getCapabilities((tenant?.vertical ?? "restaurant") as VerticalId);
  const result = await withTenant(tenantId, async (tx): Promise<ApplyResult> => {
    const [shipment] = await tx.select().from(shipments)
      .where(and(eq(shipments.tenantId, tenantId), eq(shipments.courier, courier), eq(shipments.trackingNumber, event.trackingNumber)))
      .orderBy(desc(shipments.createdAt)).limit(1).for("update");

    const [stored] = await tx.insert(shipmentEvents).values({
      tenantId, shipmentId: shipment?.id ?? null, courier, source, dedupeKey: event.dedupeKey.slice(0, 300),
      trackingNumber: event.trackingNumber, courierStatus: event.code.slice(0, 200), courierStatusText: event.text?.slice(0, 500) ?? null,
      milestone: event.milestone, raw: (event.raw ?? {}) as object, occurredAt: event.occurredAt,
    }).onConflictDoNothing().returning({ id: shipmentEvents.id });
    if (!stored) return { outcome: "duplicate", orderId: shipment?.orderId ?? null, orderStatus: null };
    if (!shipment) return { outcome: "unknown_shipment", orderId: null, orderStatus: null };
    if (shipment.courierStatusAt && event.occurredAt < shipment.courierStatusAt) {
      return { outcome: "stale", orderId: shipment.orderId, orderStatus: null };
    }

    const now = new Date();
    const firstTime = (col: Date | null) => col ?? event.occurredAt;
    const m = event.milestone;
    await tx.update(shipments).set({
      courierStatus: event.code.slice(0, 200), courierStatusText: event.text?.slice(0, 500) ?? null,
      courierStatusAt: event.occurredAt, milestone: m, updatedAt: now,
      ...(m === "picked_up" || m === "in_transit" ? { pickedUpAt: firstTime(shipment.pickedUpAt) } : {}),
      ...(m === "out_for_delivery" ? { outForDeliveryAt: firstTime(shipment.outForDeliveryAt) } : {}),
      ...(m === "delivered" ? { deliveredAt: firstTime(shipment.deliveredAt), codCollected: Number(shipment.codAmount) > 0 ? true : null } : {}),
      ...(m === "returned" ? { returnedAt: firstTime(shipment.returnedAt), codCollected: Number(shipment.codAmount) > 0 ? false : null } : {}),
    }).where(eq(shipments.id, shipment.id));

    const [order] = await tx.select().from(orders).where(eq(orders.id, shipment.orderId)).limit(1).for("update");
    let applied = false;
    if (order && shipment.state === "active") {
      let current = order.status;
      const target = targetFor(m, current);
      if (target === "cancelled") {
        // The same path as a staff cancellation: stock back once, prepaid
        // notice, shipment closed (review item 1).
        if (canTransition(current, "cancelled", order.fulfillmentType, { hasShipment: true })
          && await cancelOrderWithShipment(tx, { order, from: current, shipment, caps, actor: { by: "courier", courierStatus: event.code } })) {
          current = "cancelled";
          applied = true;
        }
      } else if (target && target !== current) {
        for (const step of stepsTo(current, target)) {
          if (!canTransition(current, step, order.fulfillmentType, { hasShipment: true })) break;
          await moveOrder(tx, order, current, step, courier, event);
          current = step;
          applied = true;
          if (step === "returned") await handleReturnedOrder(tx, { ...order, status: step }, courier, caps);
        }
      }
      // Tell the customer only what the ORDER now says (review item 9): a
      // "delivered" from a confused courier on a cancelled order sends nothing.
      const message = customerMessageFor(m);
      if (message && current === orderStatusForMilestone(m) && !shipment.notified[message]) {
        await enqueueStatusUpdate(tx, order, `shipment.${message}`);
        await tx.update(shipments)
          .set({ notified: sql`${shipments.notified} || ${JSON.stringify({ [message]: now.toISOString() })}::jsonb` })
          .where(eq(shipments.id, shipment.id));
      }
      await tx.update(shipmentEvents).set({ applied: true }).where(eq(shipmentEvents.id, stored.id));
      return { outcome: applied ? "applied" : "stored", orderId: order.id, orderStatus: current };
    }
    return { outcome: "stored", orderId: shipment.orderId, orderStatus: order?.status ?? null };
  });
  if (result.outcome === "applied" || result.outcome === "stored") {
    await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: result.orderId ? [result.orderId] : [] });
  }
  return result;
}

/**
 * One courier-driven status change (never a cancellation — that is
 * `cancelOrderWithShipment`): guarded UPDATE (serialises with any
 * concurrent writer, like `transitionStatus`), history row, audit event with a
 * system actor — no person moved this order, the courier did.
 */
async function moveOrder(tx: Tx, order: Order, from: OrderStatus, to: OrderStatus, courier: CourierCode, event: CourierEvent): Promise<void> {
  const [updated] = await tx.update(orders)
    .set({ status: to, updatedAt: new Date() })
    .where(and(eq(orders.id, order.id), eq(orders.status, from)))
    .returning({ id: orders.id });
  if (!updated) return;
  const reason = `courier:${courier}:${event.code}`.slice(0, 200);
  await tx.insert(orderStatusEvents).values({ tenantId: order.tenantId, orderId: order.id, fromStatus: from, toStatus: to, changedByUserId: null, reason });
  await recordAuditEvent(
    { tenantId: order.tenantId, branchId: order.branchId, actorUserId: null, fingerprint: emptyFingerprint() },
    { action: "order.status_changed", entityType: "order", entityId: order.id,
      summary: `Order status ${from} → ${to} (courier update)`,
      metadata: { before: from, after: to, courier, courierStatus: event.code, trackingNumber: event.trackingNumber }, actorType: "system" },
    tx,
  );
}
