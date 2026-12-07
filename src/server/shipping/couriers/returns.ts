import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { reverseOrderDeductions } from "@/server/inventory/service";
import { notify } from "@/server/notifications/service";
import { money } from "@/server/ordering/service";
import type { Order } from "@/server/ordering/schema";
import type { CourierCode } from "./types";

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

/** A prepaid order's money is still with the merchant when its parcel comes back. */
export function refundOwedFor(order: Pick<Order, "paymentStatus" | "total" | "status">): string | null {
  if (order.status !== "returned") return null;
  return order.paymentStatus === "paid" ? money(Number(order.total)) : null;
}

/**
 * What a courier return does to the order (S6, D7), on the courier event's own
 * transaction, the moment the order reaches `returned`:
 *
 * 1. STOCK comes back through the inventory module: `reverseOrderDeductions`
 *    appends `refund_restock` rows against the same lots the sale took —
 *    exactly what a cancellation does, and idempotent the same way.
 * 2. PAYMENT of a cash-on-delivery order stays `unpaid`: the courier collected
 *    nothing (the shipment records `cod_collected = false`), and `markPaid`
 *    refuses a returned order so no one can record cash that never came.
 * 3. A PREPAID order (`paid`) is NOT refunded here. There is no payment gateway
 *    on this base to send money back, and every refund row names the staff
 *    member who issued it. The owner is told a refund is owed; recording it
 *    through the existing refund flow (`issueRefund`) issues the fiscal
 *    `return_receipt` when the sale had an e-receipt.
 * 4. REVENUE: `returned` is excluded by the analytics `SOLD` filter.
 */
export async function handleReturnedOrder(tx: Tx, order: Order, courier: CourierCode, caps: { inventory: boolean }): Promise<void> {
  if (caps.inventory) await reverseOrderDeductions(tx, { tenantId: order.tenantId, orderId: order.id });
  const refundOwed = refundOwedFor({ ...order, status: "returned" });
  if (refundOwed) {
    await notify({ tenantId: order.tenantId }, {
      type: "system_alert", severity: "warning",
      title: `Refund owed — order #${order.orderNumber} was returned`,
      body: `The courier returned order #${order.orderNumber}, which was paid in advance (${refundOwed}). Send the money back to the customer, then record the refund on the order page.`,
      entityType: "order", entityId: order.id, targets: [{ role: "owner" }], channels: ["in_app"], branchId: order.branchId,
    }, tx);
  }
  await recordAuditEvent(
    { tenantId: order.tenantId, branchId: order.branchId, actorUserId: null, fingerprint: emptyFingerprint() },
    { action: "order.returned", entityType: "order", entityId: order.id,
      summary: `Order #${order.orderNumber} returned by the courier`,
      metadata: { courier, restocked: caps.inventory, paymentStatus: order.paymentStatus, refundOwed }, actorType: "system" },
    tx,
  );
}
