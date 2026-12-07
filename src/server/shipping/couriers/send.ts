import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, notExists, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { publishTenantEvent } from "@/server/realtime/publish";
import { reverseOrderDeductions } from "@/server/inventory/service";
import { getTenantById } from "@/server/tenancy";
import { getCapabilities, type VerticalId } from "@/server/verticals";
import { orders, orderItems, orderStatusEvents, type Order } from "@/server/ordering/schema";
import { canTransition } from "@/server/ordering/state-machine";
import { money } from "@/server/ordering/service";
import { redactedCause } from "@/lib/redacted-cause";
import { getCourierAccount, providerForAccount, webhookUrlFor, type CourierDeps } from "./accounts";
import { BOSTA_WEBHOOK_HEADER } from "./bosta";
import { webhookToken } from "./crypto";
import { CourierError, ShipmentRefusedError } from "./errors";
import { COURIER_NAMES } from "./registry";
import { shipments, type Shipment } from "./schema";
import type { CourierCode, CourierLabel } from "./types";

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

/** Statuses an order may be sent to a courier from (D4). */
export const SENDABLE_STATUSES = ["confirmed", "preparing", "ready"] as const;
/** Bulk sends are sequential and capped (rate limits are undocumented — U13). */
export const BULK_SEND_LIMIT = 50;

function auditCtx(tenantId: string, branchId: string | null, audit?: AuditActorInput) {
  return { tenantId, branchId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

/** Why this order cannot be sent, or null when it can. */
export function sendRefusal(order: Order, hasActiveShipment: boolean): ShipmentRefusedError | null {
  if (order.fulfillmentType !== "shipping") return new ShipmentRefusedError("courier_not_applicable", `Order #${order.orderNumber} is not a shipped order`);
  if (hasActiveShipment) return new ShipmentRefusedError("already_sent", `Order #${order.orderNumber} is already with a courier`);
  if (!(SENDABLE_STATUSES as readonly string[]).includes(order.status)) {
    return new ShipmentRefusedError("not_sendable", `Order #${order.orderNumber} is ${order.status.replace(/_/g, " ")} — confirm it first`);
  }
  if (order.rxReviewStatus === "pending" || order.rxReviewStatus === "rejected") return new ShipmentRefusedError("rx_review", `Order #${order.orderNumber} is awaiting prescription review`);
  if (order.paymentStatus === "pending_verification") return new ShipmentRefusedError("payment_unverified", `Order #${order.orderNumber} has a payment awaiting verification`);
  if (order.paymentStatus !== "unpaid" && order.paymentStatus !== "paid") {
    return new ShipmentRefusedError("payment_state", `Order #${order.orderNumber} is ${order.paymentStatus.replace(/_/g, " ")} — the cash to collect is unclear`);
  }
  return null;
}

/** Cash on delivery from the order's SERVER total; nothing for a prepaid order. */
export function codAmountFor(order: Pick<Order, "paymentStatus" | "total">): string {
  return order.paymentStatus === "paid" ? "0.00" : money(Number(order.total));
}

async function activeShipment(tx: Tx, orderId: string): Promise<Shipment | null> {
  const [s] = await tx.select().from(shipments).where(and(eq(shipments.orderId, orderId), eq(shipments.state, "active"))).limit(1);
  return s ?? null;
}

export type SentShipment = { orderId: string; orderNumber: number; shipmentId: string; trackingNumber: string; courier: CourierCode };

/**
 * Hands one order to a courier (D5). The courier call is made OUTSIDE any
 * transaction; the shipment row and the order's move to `awaiting_pickup`
 * then commit together, re-checked under a row lock. If that commit fails after
 * the courier accepted, the courier shipment is cancelled best-effort, so a
 * parcel is never booked for an order ServeOS does not show as sent.
 */
export async function sendToCourier(tenantId: string, orderId: string, courier: CourierCode, audit?: AuditActorInput, deps: CourierDeps = {}): Promise<SentShipment> {
  const { order, items, existing } = await withTenant(tenantId, async (tx) => {
    const [o] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!o) throw new ShipmentRefusedError("not_found", "Order not found");
    return { order: o, items: await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId)), existing: await activeShipment(tx, orderId) };
  });
  const refusal = sendRefusal(order, Boolean(existing));
  if (refusal) throw refusal;

  const account = await getCourierAccount(tenantId, courier);
  const provider = providerForAccount(account, deps);
  const shipmentId = randomUUID();
  const codAmount = codAmountFor(order);
  const address = order.shippingAddress;
  if (!address) throw new ShipmentRefusedError("no_address", `Order #${order.orderNumber} has no shipping address`);

  const created = await provider.createShipment({
    shipmentId, orderNumber: order.orderNumber,
    receiver: { name: order.customerName, phone: order.customerPhone },
    address, codAmount,
    itemsCount: items.reduce((n, i) => n + i.quantity, 0),
    description: items.map((i) => `${i.quantity}× ${i.nameEn}`).join(", "),
    notes: order.notes ?? undefined,
    webhook: { url: webhookUrlFor(courier, account.endpointKey), headerName: BOSTA_WEBHOOK_HEADER, token: webhookToken(account.endpointKey) },
  });

  try {
    await withTenant(tenantId, async (tx) => {
      const [locked] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1).for("update");
      const again = sendRefusal(locked, Boolean(await activeShipment(tx, orderId)));
      if (again) throw again;
      if (!canTransition(locked.status, "awaiting_pickup", locked.fulfillmentType, { hasShipment: true })) {
        throw new ShipmentRefusedError("not_sendable", `Order #${locked.orderNumber} can no longer be sent`);
      }
      await tx.insert(shipments).values({
        id: shipmentId, tenantId, orderId, courierAccountId: account.id, courier,
        courierShipmentId: created.courierShipmentId, trackingNumber: created.trackingNumber,
        trackingUrl: provider.trackingUrl(created.trackingNumber), codAmount,
        // `courier_status_at` stays null: it orders COURIER events, and our own
        // clock must not outrank the courier's first one (clock skew would
        // otherwise drop a real pickup as "stale").
        courierStatus: "created", milestone: "awaiting_pickup",
        createdByUserId: audit?.actorUserId ?? null,
      });
      await tx.update(orders).set({ status: "awaiting_pickup", updatedAt: new Date() }).where(eq(orders.id, orderId));
      await tx.insert(orderStatusEvents).values({
        tenantId, orderId, fromStatus: locked.status, toStatus: "awaiting_pickup",
        changedByUserId: audit?.actorUserId ?? null, reason: `sent to ${courier}`,
      });
      await recordAuditEvent(auditCtx(tenantId, locked.branchId, audit), {
        action: "shipment.created", entityType: "order", entityId: orderId,
        summary: `Order #${locked.orderNumber} sent to ${COURIER_NAMES[courier]} — ${created.trackingNumber}`,
        metadata: { courier, shipmentId, trackingNumber: created.trackingNumber, codAmount, before: locked.status, after: "awaiting_pickup", roleKey: audit?.roleKey ?? null },
        actorType: audit?.actorType,
      }, tx);
    });
  } catch (e) {
    try {
      await provider.cancelShipment({ courierShipmentId: created.courierShipmentId, trackingNumber: created.trackingNumber });
    } catch (cancelErr) {
      console.error(`[couriers] order ${orderId}: ${courier} shipment ${created.trackingNumber} was created but not recorded, and cancelling it failed`, redactedCause(cancelErr));
    }
    throw e;
  }
  await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [orderId] });
  return { orderId, orderNumber: order.orderNumber, shipmentId, trackingNumber: created.trackingNumber, courier };
}

export type BulkSendResult = {
  sent: SentShipment[];
  refused: { orderId: string; orderNumber: number | null; reason: string }[];
};

/** Each order is sent independently; one refusal never stops the rest. */
export async function sendManyToCourier(tenantId: string, orderIds: string[], courier: CourierCode, audit?: AuditActorInput, deps: CourierDeps = {}): Promise<BulkSendResult> {
  const ids = [...new Set(orderIds)];
  if (ids.length > BULK_SEND_LIMIT) throw new ShipmentRefusedError("too_many", `Send at most ${BULK_SEND_LIMIT} orders at a time`);
  const numbers = new Map((await withTenant(tenantId, (tx) =>
    ids.length ? tx.select({ id: orders.id, n: orders.orderNumber }).from(orders).where(inArray(orders.id, ids)) : [])).map((r) => [r.id, r.n]));
  const result: BulkSendResult = { sent: [], refused: [] };
  for (const id of ids) {
    try {
      result.sent.push(await sendToCourier(tenantId, id, courier, audit, deps));
    } catch (e) {
      if (!(e instanceof CourierError)) console.error(`[couriers] bulk send: order ${id} failed`, redactedCause(e));
      result.refused.push({
        orderId: id, orderNumber: numbers.get(id) ?? null,
        reason: e instanceof CourierError ? e.message : "Unexpected error — try this order again",
      });
    }
  }
  return result;
}

/**
 * Cancels while the parcel waits for pickup: at the courier first (outside the
 * transaction), then the shipment and the order together, with the stock
 * returned exactly as any cancellation returns it.
 */
export async function cancelShipmentAndOrder(tenantId: string, orderId: string, audit?: AuditActorInput, deps: CourierDeps = {}): Promise<void> {
  const tenant = await getTenantById(tenantId);
  const caps = getCapabilities((tenant?.vertical ?? "restaurant") as VerticalId);
  const { order, shipment } = await withTenant(tenantId, async (tx) => {
    const [o] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    return { order: o ?? null, shipment: o ? await activeShipment(tx, orderId) : null };
  });
  if (!order || !shipment) throw new ShipmentRefusedError("no_shipment", "This order has no active courier shipment");
  if (order.status !== "awaiting_pickup") throw new ShipmentRefusedError("picked_up", `Order #${order.orderNumber} is already with the courier — ask the courier to return it`);
  const account = await getCourierAccount(tenantId, shipment.courier);
  await providerForAccount(account, deps).cancelShipment({ courierShipmentId: shipment.courierShipmentId, trackingNumber: shipment.trackingNumber });

  await withTenant(tenantId, async (tx) => {
    const [cancelled] = await tx.update(orders).set({ status: "cancelled", cancelReason: "cancelled_by_staff", updatedAt: new Date() })
      .where(and(eq(orders.id, orderId), eq(orders.status, "awaiting_pickup"))).returning();
    if (!cancelled) throw new ShipmentRefusedError("picked_up", `Order #${order.orderNumber} changed while cancelling — check the courier`);
    await tx.update(shipments).set({ state: "cancelled", milestone: "cancelled", updatedAt: new Date() }).where(eq(shipments.id, shipment.id));
    if (caps.inventory) await reverseOrderDeductions(tx, { tenantId, orderId });
    await tx.insert(orderStatusEvents).values({ tenantId, orderId, fromStatus: "awaiting_pickup", toStatus: "cancelled", changedByUserId: audit?.actorUserId ?? null, reason: "courier shipment cancelled" });
    await recordAuditEvent(auditCtx(tenantId, order.branchId, audit), {
      action: "shipment.cancelled", entityType: "order", entityId: orderId,
      summary: `Order #${order.orderNumber}: ${COURIER_NAMES[shipment.courier]} shipment ${shipment.trackingNumber} cancelled, order cancelled`,
      metadata: { courier: shipment.courier, trackingNumber: shipment.trackingNumber, before: "awaiting_pickup", after: "cancelled", roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
  });
  await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [orderId] });
}

/** The order's newest shipment (active or cancelled), for display. */
export async function getOrderShipment(tenantId: string, orderId: string): Promise<Shipment | null> {
  const [s] = await withTenant(tenantId, (tx) =>
    tx.select().from(shipments).where(eq(shipments.orderId, orderId)).orderBy(desc(shipments.createdAt)).limit(1));
  return s ?? null;
}

/** The airway bill, fetched from the courier on demand (not stored). */
export async function getShipmentLabel(tenantId: string, orderId: string, deps: CourierDeps = {}): Promise<{ label: CourierLabel; trackingNumber: string }> {
  const shipment = await getOrderShipment(tenantId, orderId);
  if (!shipment || shipment.state !== "active") throw new ShipmentRefusedError("no_shipment", "This order has no active courier shipment");
  const account = await getCourierAccount(tenantId, shipment.courier);
  const label = await providerForAccount(account, deps).getLabel({ courierShipmentId: shipment.courierShipmentId, trackingNumber: shipment.trackingNumber });
  return { label, trackingNumber: shipment.trackingNumber };
}

/** Shipped orders that can go to a courier now, for the orders list's multi-select. */
export async function listSendableOrders(tenantId: string, limit = 100): Promise<Order[]> {
  return withTenant(tenantId, (tx) => tx.select().from(orders).where(and(
    eq(orders.fulfillmentType, "shipping"),
    inArray(orders.status, [...SENDABLE_STATUSES]),
    inArray(orders.paymentStatus, ["unpaid", "paid"]),
    notExists(tx.select({ one: sql`1` }).from(shipments).where(and(eq(shipments.orderId, orders.id), eq(shipments.state, "active")))),
  )).orderBy(orders.placedAt).limit(limit));
}
