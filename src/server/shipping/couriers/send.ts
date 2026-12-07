import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, notExists, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { publishTenantEvent } from "@/server/realtime/publish";
import { getTenantById } from "@/server/tenancy";
import { getCapabilities, type VerticalId } from "@/server/verticals";
import { orders, orderItems, orderStatusEvents, type Order } from "@/server/ordering/schema";
import { canTransition } from "@/server/ordering/state-machine";
import { money } from "@/server/ordering/service";
import { redactedCause } from "@/lib/redacted-cause";
import { getCourierAccount, providerForAccount, webhookUrlFor, type CourierDeps } from "./accounts";
import { BOSTA_WEBHOOK_HEADER } from "./bosta";
import { webhookToken } from "./crypto";
import { CourierError, CourierNotConnectedError, CourierProtocolError, CourierRequestError, ShipmentRefusedError } from "./errors";
import { cancelOrderWithShipment } from "./cancel";
import { COURIER_NAMES } from "./registry";
import { shipments, type Shipment } from "./schema";
import type { CourierCode, CourierLabel, CourierProvider } from "./types";

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

/** Statuses an order may be sent to a courier from (D4). */
export const SENDABLE_STATUSES = ["confirmed", "preparing", "ready"] as const;
/** Bulk sends are sequential and capped (rate limits are undocumented — U13). */
export const BULK_SEND_LIMIT = 50;
/**
 * How long a bulk send keeps STARTING sends (review item 5). The orders page
 * declares `maxDuration = 120`; one send can take two courier calls at the
 * transport's 15 s timeout, so 75 s leaves room for the last one to finish.
 */
export const BULK_SEND_BUDGET_MS = 75_000;

function auditCtx(tenantId: string, branchId: string | null, audit?: AuditActorInput) {
  return { tenantId, branchId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

/** Why this order cannot be sent, or null when it can. */
export function sendRefusal(order: Order, open: Pick<Shipment, "state"> | null): ShipmentRefusedError | null {
  if (order.fulfillmentType !== "shipping") return new ShipmentRefusedError("courier_not_applicable", `Order #${order.orderNumber} is not a shipped order`);
  if (open?.state === "pending") return new ShipmentRefusedError("already_sent", `A courier booking for order #${order.orderNumber} is still being confirmed — try again later`);
  if (open) return new ShipmentRefusedError("already_sent", `Order #${order.orderNumber} is already with a courier`);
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

/** A pending (booking in flight) or active shipment — either one blocks another send. */
async function openShipment(tx: Tx, orderId: string): Promise<Shipment | null> {
  const [s] = await tx.select().from(shipments).where(and(eq(shipments.orderId, orderId), inArray(shipments.state, ["pending", "active"]))).limit(1);
  return s ?? null;
}

/**
 * Whether a failed create call PROVES the courier booked nothing. A refusal it
 * answered (4xx, a J&T business error code, bad credentials, an address it does
 * not serve, our own up-front refusal) does; a network error, a timeout, a 5xx
 * or an unreadable answer does not — the booking may exist, so the pending row
 * stays for the worker to resolve by its client reference.
 */
function bookingSurelyAbsent(e: unknown): boolean {
  if (e instanceof CourierProtocolError) return false;
  if (e instanceof CourierRequestError) return e.httpStatus < 500;
  return e instanceof CourierError;
}

async function dropPendingRow(tenantId: string, shipmentId: string): Promise<void> {
  await withTenant(tenantId, (tx) => tx.delete(shipments).where(and(eq(shipments.id, shipmentId), eq(shipments.state, "pending"))));
}

export type SentShipment = { orderId: string; orderNumber: number; shipmentId: string; trackingNumber: string; courier: CourierCode };

/**
 * Hands one order to a courier (D5), recoverably (review item 5):
 *
 * 1. Under a row lock on the order: re-check it, compute the cash on delivery
 *    from the locked row, ask the courier whether it can carry that amount
 *    (Bosta: positive, ≤ 30,000 EGP), and record a `pending` shipment carrying
 *    the client reference the courier will store. Commit.
 * 2. Call the courier OUTSIDE any transaction.
 * 3. Under the lock again: re-check the order and that the cash on delivery is
 *    still what was booked, then turn the pending row active and move the
 *    order to `awaiting_pickup`, together.
 *
 * If step 3 fails, the courier booking is cancelled at once (best effort). If
 * the function dies between 2 and 3, or the courier's answer is lost, the
 * pending row remains: `reconcilePendingShipments` (the courier worker) finds
 * the booking by its reference and cancels it. A pending row blocks a second
 * send of the same order until then.
 */
export async function sendToCourier(tenantId: string, orderId: string, courier: CourierCode, audit?: AuditActorInput, deps: CourierDeps = {}): Promise<SentShipment> {
  const account = await getCourierAccount(tenantId, courier);
  const provider = providerForAccount(account, deps);
  const shipmentId = randomUUID();

  const { order, items, codAmount, clientReference } = await withTenant(tenantId, async (tx) => {
    const [o] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1).for("update");
    if (!o) throw new ShipmentRefusedError("not_found", "Order not found");
    const refusal = sendRefusal(o, await openShipment(tx, orderId));
    if (refusal) throw refusal;
    if (!o.shippingAddress) throw new ShipmentRefusedError("no_address", `Order #${o.orderNumber} has no shipping address`);
    const cod = codAmountFor(o);
    const courierRefusal = provider.refusalFor(cod);
    if (courierRefusal) throw courierRefusal;
    const reference = provider.clientReference(shipmentId, o.orderNumber);
    await tx.insert(shipments).values({
      id: shipmentId, tenantId, orderId, courierAccountId: account.id, courier, state: "pending",
      clientReference: reference, codAmount: cod, createdByUserId: audit?.actorUserId ?? null,
    });
    return { order: o, items: await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId)), codAmount: cod, clientReference: reference };
  });

  let created: Awaited<ReturnType<CourierProvider["createShipment"]>>;
  try {
    created = await provider.createShipment({
      shipmentId, clientReference, orderNumber: order.orderNumber,
      receiver: { name: order.customerName, phone: order.customerPhone },
      address: order.shippingAddress!, codAmount,
      itemsCount: items.reduce((n, i) => n + i.quantity, 0),
      description: items.map((i) => `${i.quantity}× ${i.nameEn}`).join(", "),
      notes: order.notes ?? undefined,
      webhook: { url: webhookUrlFor(courier, account.endpointKey), headerName: BOSTA_WEBHOOK_HEADER, token: webhookToken(account.endpointKey) },
    });
  } catch (e) {
    if (bookingSurelyAbsent(e)) {
      await dropPendingRow(tenantId, shipmentId);
      throw e;
    }
    console.error(`[couriers] order ${orderId}: ${courier} did not confirm booking ${clientReference}; left pending for the worker`, redactedCause(e));
    throw new ShipmentRefusedError("booking_unconfirmed",
      `${COURIER_NAMES[courier]} did not confirm the booking for order #${order.orderNumber}. ServeOS will check with the courier and cancel any booking it made within the hour; send the order again after that.`);
  }

  try {
    await withTenant(tenantId, async (tx) => {
      const [locked] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1).for("update");
      const [pending] = await tx.select().from(shipments)
        .where(and(eq(shipments.id, shipmentId), eq(shipments.state, "pending"))).limit(1).for("update");
      if (!pending) throw new ShipmentRefusedError("not_sendable", `Order #${locked.orderNumber}'s booking was released while the courier was answering`);
      const again = sendRefusal(locked, await activeShipment(tx, orderId));
      if (again) throw again;
      if (!canTransition(locked.status, "awaiting_pickup", locked.fulfillmentType, { hasShipment: true })) {
        throw new ShipmentRefusedError("not_sendable", `Order #${locked.orderNumber} can no longer be sent`);
      }
      // Review item 6: the amount the courier will collect must still be right.
      if (codAmountFor(locked) !== codAmount) {
        throw new ShipmentRefusedError("cod_changed", `Order #${locked.orderNumber}'s payment changed while it was being booked — the courier booking was cancelled; send it again`);
      }
      await tx.update(shipments).set({
        state: "active", courierShipmentId: created.courierShipmentId, trackingNumber: created.trackingNumber,
        trackingUrl: provider.trackingUrl(created.trackingNumber),
        // `courier_status_at` stays null: it orders COURIER events, and our own
        // clock must not outrank the courier's first one (clock skew would
        // otherwise drop a real pickup as "stale").
        courierStatus: "created", milestone: "awaiting_pickup", updatedAt: new Date(),
      }).where(eq(shipments.id, shipmentId));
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
    const ref = { courierShipmentId: created.courierShipmentId, trackingNumber: created.trackingNumber };
    try {
      await provider.cancelShipment(ref);
      await dropPendingRow(tenantId, shipmentId);
    } catch (cancelErr) {
      console.error(`[couriers] order ${orderId}: ${courier} shipment ${created.trackingNumber} was created but not recorded, and cancelling it failed; left pending for the worker`, redactedCause(cancelErr));
      // Keep what the courier told us, so the worker cancels by tracking number.
      await withTenant(tenantId, (tx) => tx.update(shipments).set({ courierShipmentId: ref.courierShipmentId, trackingNumber: ref.trackingNumber, updatedAt: new Date() })
        .where(and(eq(shipments.id, shipmentId), eq(shipments.state, "pending")))).catch(() => undefined);
    }
    throw e;
  }
  await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [orderId] });
  return { orderId, orderNumber: order.orderNumber, shipmentId, trackingNumber: created.trackingNumber, courier };
}

export type BulkSendResult = {
  sent: SentShipment[];
  refused: { orderId: string; orderNumber: number | null; reason: string }[];
  /** Not tried because the action's time budget ran out — the merchant sends them again. */
  notAttempted: { orderId: string; orderNumber: number | null; reason: string }[];
};

export type BulkSendOptions = {
  /** Stop STARTING sends after this long; see BULK_SEND_BUDGET_MS. */
  budgetMs?: number;
  clockMs?: () => number;
};

/**
 * Each order is sent independently; one refusal never stops the rest. The
 * action runs inside a page whose `maxDuration` is 120 s: sends are started
 * only within BULK_SEND_BUDGET_MS, leaving room for one slow send (two courier
 * calls at the transport's 15 s timeout) to finish. Orders not reached come
 * back as `notAttempted`, and the panel tells the merchant to send them again.
 */
export async function sendManyToCourier(tenantId: string, orderIds: string[], courier: CourierCode, audit?: AuditActorInput, deps: CourierDeps = {}, opts: BulkSendOptions = {}): Promise<BulkSendResult> {
  const clock = opts.clockMs ?? Date.now;
  const started = clock();
  const budget = opts.budgetMs ?? BULK_SEND_BUDGET_MS;
  const ids = [...new Set(orderIds)];
  if (ids.length > BULK_SEND_LIMIT) throw new ShipmentRefusedError("too_many", `Send at most ${BULK_SEND_LIMIT} orders at a time`);
  const numbers = new Map((await withTenant(tenantId, (tx) =>
    ids.length ? tx.select({ id: orders.id, n: orders.orderNumber }).from(orders).where(inArray(orders.id, ids)) : [])).map((r) => [r.id, r.n]));
  const result: BulkSendResult = { sent: [], refused: [], notAttempted: [] };
  for (const id of ids) {
    if (clock() - started > budget) {
      result.notAttempted.push({ orderId: id, orderNumber: numbers.get(id) ?? null, reason: "Not sent — this batch ran out of time; send it again" });
      continue;
    }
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

export type CancelShipmentOptions = {
  /**
   * The courier account is gone (disconnected), so the booking cannot be
   * cancelled from here: close the shipment and cancel the order in ServeOS
   * only. Requires `confirmedAtCourier` — the merchant confirms they cancel it
   * at the courier themselves. Refused while the courier is connected.
   */
  localOnly?: boolean;
  confirmedAtCourier?: boolean;
};

/**
 * Cancels while the parcel waits for pickup: at the courier first (outside the
 * transaction), then the order through `cancelOrderWithShipment` — the same
 * path a courier's own cancellation takes (stock back once, prepaid notice,
 * shipment closed).
 */
export async function cancelShipmentAndOrder(tenantId: string, orderId: string, audit?: AuditActorInput, deps: CourierDeps = {}, opts: CancelShipmentOptions = {}): Promise<void> {
  const tenant = await getTenantById(tenantId);
  const caps = getCapabilities((tenant?.vertical ?? "restaurant") as VerticalId);
  const { order, shipment } = await withTenant(tenantId, async (tx) => {
    const [o] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    return { order: o ?? null, shipment: o ? await activeShipment(tx, orderId) : null };
  });
  if (!order || !shipment) throw new ShipmentRefusedError("no_shipment", "This order has no active courier shipment");
  if (order.status !== "awaiting_pickup") throw new ShipmentRefusedError("picked_up", `Order #${order.orderNumber} is already with the courier — ask the courier to return it`);

  if (opts.localOnly) {
    const connected = await getCourierAccount(tenantId, shipment.courier).then(() => true, (e) => {
      if (e instanceof CourierNotConnectedError) return false;
      throw e;
    });
    if (connected) throw new ShipmentRefusedError("courier_connected", `${COURIER_NAMES[shipment.courier]} is connected — cancel the shipment through the courier instead`);
    if (!opts.confirmedAtCourier) {
      throw new ShipmentRefusedError("confirm_courier_cancel", `Confirm that you will also cancel shipment ${shipment.trackingNumber} with ${COURIER_NAMES[shipment.courier]} — ServeOS can no longer reach it`);
    }
  } else {
    const account = await getCourierAccount(tenantId, shipment.courier);
    await providerForAccount(account, deps).cancelShipment({ courierShipmentId: shipment.courierShipmentId!, trackingNumber: shipment.trackingNumber! });
  }

  await withTenant(tenantId, async (tx) => {
    const [locked] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1).for("update");
    const done = locked?.status === "awaiting_pickup" && await cancelOrderWithShipment(tx, {
      order: locked, from: "awaiting_pickup", shipment, caps, confirmedAtCourier: opts.confirmedAtCourier,
      actor: { by: "staff", actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint, roleKey: audit?.roleKey ?? null, actorType: audit?.actorType, localOnly: opts.localOnly },
    });
    if (!done) throw new ShipmentRefusedError("picked_up", `Order #${order.orderNumber} changed while cancelling — check the courier`);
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
  const label = await providerForAccount(account, deps).getLabel({ courierShipmentId: shipment.courierShipmentId!, trackingNumber: shipment.trackingNumber! });
  return { label, trackingNumber: shipment.trackingNumber! };
}

/** Shipped orders that can go to a courier now, for the orders list's multi-select. */
export async function listSendableOrders(tenantId: string, limit = 100): Promise<Order[]> {
  return withTenant(tenantId, (tx) => tx.select().from(orders).where(and(
    eq(orders.fulfillmentType, "shipping"),
    inArray(orders.status, [...SENDABLE_STATUSES]),
    inArray(orders.paymentStatus, ["unpaid", "paid"]),
    notExists(tx.select({ one: sql`1` }).from(shipments).where(and(eq(shipments.orderId, orders.id), inArray(shipments.state, ["pending", "active"])))),
  )).orderBy(orders.placedAt).limit(limit));
}
