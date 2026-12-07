import { and, eq } from "drizzle-orm";
import type { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { reverseOrderDeductions } from "@/server/inventory/service";
import { notify } from "@/server/notifications/service";
import { money } from "@/server/ordering/service";
import { orders, orderStatusEvents, type Order } from "@/server/ordering/schema";
import { COURIER_NAMES } from "./registry";
import { shipments, type Shipment } from "./schema";

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

export type ShipmentCancelActor =
  | { by: "courier"; courierStatus: string }
  | { by: "staff"; actorUserId: string | null; fingerprint?: AuditActorInput["fingerprint"]; roleKey?: string | null; actorType?: AuditActorInput["actorType"]; localOnly?: boolean };

/**
 * THE one way an order with a courier shipment becomes cancelled (review
 * item 1) — whoever started it: staff from the order page (after the courier
 * accepted the cancellation, or locally once the courier account is gone), or
 * the courier itself (Bosta 48/49, J&T 已取消) while the parcel still waits for
 * pickup. On the caller's transaction, with the order row already locked:
 *
 * 1. the order moves `from → cancelled` under a guarded UPDATE (a concurrent
 *    writer makes this a no-op and the function returns false);
 * 2. the shipment is closed (`state = cancelled`), so it is no longer polled
 *    and its late events change nothing;
 * 3. STOCK comes back through `reverseOrderDeductions` — idempotent, so a
 *    staff cancel followed by the courier's own "cancelled" event, or a
 *    redelivered event, never restocks twice;
 * 4. a PREPAID order (`paid`) tells the owner a refund is owed — the money is
 *    still with the merchant and nothing refunds it automatically;
 * 5. history row + audit event (`shipment.cancelled`).
 */
export async function cancelOrderWithShipment(
  tx: Tx,
  args: { order: Order; from: Order["status"]; shipment: Shipment; caps: { inventory: boolean }; actor: ShipmentCancelActor; confirmedAtCourier?: boolean },
): Promise<boolean> {
  const { order, from, shipment, caps, actor } = args;
  const cancelReason = actor.by === "courier" ? "cancelled_by_courier" : "cancelled_by_staff";
  const [cancelled] = await tx.update(orders).set({ status: "cancelled", cancelReason, updatedAt: new Date() })
    .where(and(eq(orders.id, order.id), eq(orders.status, from))).returning({ id: orders.id });
  if (!cancelled) return false;

  await tx.update(shipments).set({ state: "cancelled", milestone: "cancelled", updatedAt: new Date() }).where(eq(shipments.id, shipment.id));
  if (caps.inventory) await reverseOrderDeductions(tx, { tenantId: order.tenantId, orderId: order.id });

  const refundOwed = order.paymentStatus === "paid" ? money(Number(order.total)) : null;
  if (refundOwed) {
    await notify({ tenantId: order.tenantId }, {
      type: "system_alert", severity: "warning",
      title: `Refund owed — order #${order.orderNumber} was cancelled`,
      body: `Order #${order.orderNumber} was paid in advance (${refundOwed}) and its ${COURIER_NAMES[shipment.courier]} shipment was cancelled${actor.by === "courier" ? " by the courier" : ""}. Send the money back to the customer.`,
      entityType: "order", entityId: order.id, targets: [{ role: "owner" }], channels: ["in_app"], branchId: order.branchId,
    }, tx);
  }

  const staff = actor.by === "staff" ? actor : null;
  const historyReason = actor.by === "courier"
    ? `courier:${shipment.courier}:${actor.courierStatus}`.slice(0, 200)
    : staff?.localOnly ? "shipment cancelled locally (courier disconnected)" : "courier shipment cancelled";
  await tx.insert(orderStatusEvents).values({
    tenantId: order.tenantId, orderId: order.id, fromStatus: from, toStatus: "cancelled",
    changedByUserId: staff?.actorUserId ?? null, reason: historyReason,
  });
  await recordAuditEvent(
    { tenantId: order.tenantId, branchId: order.branchId, actorUserId: staff?.actorUserId ?? null, fingerprint: staff?.fingerprint ?? emptyFingerprint() },
    {
      action: "shipment.cancelled", entityType: "order", entityId: order.id,
      summary: actor.by === "courier"
        ? `Order #${order.orderNumber}: ${COURIER_NAMES[shipment.courier]} cancelled shipment ${shipment.trackingNumber}, order cancelled`
        : `Order #${order.orderNumber}: ${COURIER_NAMES[shipment.courier]} shipment ${shipment.trackingNumber} cancelled${staff?.localOnly ? " locally" : ""}, order cancelled`,
      metadata: {
        by: actor.by, courier: shipment.courier, trackingNumber: shipment.trackingNumber, before: from, after: "cancelled",
        restocked: caps.inventory, paymentStatus: order.paymentStatus, refundOwed,
        ...(actor.by === "courier" ? { courierStatus: actor.courierStatus } : { roleKey: staff?.roleKey ?? null }),
        ...(staff?.localOnly ? { localOnly: true, confirmedAtCourier: args.confirmedAtCourier === true } : {}),
      },
      actorType: actor.by === "courier" ? "system" : staff?.actorType,
    },
    tx,
  );
  return true;
}
