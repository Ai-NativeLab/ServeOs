import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import type { db } from "@/db/client";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { notify } from "@/server/notifications/service";
import { orders } from "@/server/ordering/schema";
import { orderPayments } from "@/server/pos/tender-schema";
import { refunds, refundPayments } from "@/server/pos/refund-schema";

/**
 * A deposit order can hold two kinds of money (#232, design §5): what came
 * through the store's gateway (the online deposit) and what was taken by hand
 * (an offline deposit the merchant confirmed, the balance at the door or till).
 * Each goes back the way it came, so each has its own refund ceiling.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const minor = (v: string) => Math.round(Number(v) * 100);

/** Paid minus refunded, per source, in minor units — on the caller's transaction (under its order lock). */
export async function refundableBySource(tx: Tx, orderId: string): Promise<{ gatewayMinor: number; byHandMinor: number }> {
  const paidGateway = await tx.select({ amount: orderPayments.amount }).from(orderPayments)
    .where(and(eq(orderPayments.orderId, orderId), isNotNull(orderPayments.gatewayProvider)));
  const paidByHand = await tx.select({ amount: orderPayments.amount }).from(orderPayments)
    .where(and(eq(orderPayments.orderId, orderId), isNull(orderPayments.gatewayProvider)));
  const backGateway = await tx.select({ amount: refundPayments.amount }).from(refundPayments)
    .innerJoin(refunds, eq(refunds.id, refundPayments.refundId))
    .where(and(eq(refunds.orderId, orderId), isNotNull(refundPayments.gatewayProvider)));
  const backByHand = await tx.select({ amount: refundPayments.amount }).from(refundPayments)
    .innerJoin(refunds, eq(refunds.id, refundPayments.refundId))
    .where(and(eq(refunds.orderId, orderId), isNull(refundPayments.gatewayProvider)));
  const sum = (rows: { amount: string }[]) => rows.reduce((n, r) => n + minor(r.amount), 0);
  return { gatewayMinor: sum(paidGateway) - sum(backGateway), byHandMinor: sum(paidByHand) - sum(backByHand) };
}

/**
 * After the store cancels or rejects a deposit order: money taken BY HAND (an
 * offline deposit, a balance already collected) cannot be sent back
 * automatically. The owner is alerted and the fact audited; the refund form
 * records the manual refund once it is made. The gateway part is refunded
 * automatically by `refundCancelledOnlineOrder`. Never throws: the cancel has
 * committed.
 */
export async function flagDepositRefundDue(tenantId: string, orderId: string, userId: string | null): Promise<"flagged" | "nothing_due"> {
  try {
    return await withTenant(tenantId, async (tx) => {
      const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
      if (!order || order.depositAmount === null) return "nothing_due" as const;
      const { byHandMinor } = await refundableBySource(tx, orderId);
      if (byHandMinor <= 0) return "nothing_due" as const;
      const amount = (byHandMinor / 100).toFixed(2);
      await recordAuditEvent(
        { tenantId, branchId: order.branchId, actorUserId: userId, fingerprint: emptyFingerprint() },
        {
          action: "payment.deposit_refund_due", entityType: "order", entityId: orderId,
          summary: `Order #${order.orderNumber} ${order.status}: ${amount} taken by hand must be refunded manually`,
          metadata: { amount, deposit: order.depositAmount, paymentMethod: order.paymentMethod, orderStatus: order.status },
          actorType: userId ? "user" : "system",
        },
        tx,
      );
      await notify({ tenantId }, {
        type: "system_alert", severity: "critical",
        title: `Refund the deposit — order #${order.orderNumber} was ${order.status}`,
        body: `The customer paid ${amount} for this order by transfer or in person. Send it back to them, then record the refund on the order page.`,
        entityType: "order", entityId: orderId, branchId: order.branchId,
        targets: [{ role: "owner" }], channels: ["in_app"],
      }, tx);
      return "flagged" as const;
    });
  } catch (e) {
    console.error(`[payments] deposit refund alert failed for order ${orderId}`, e instanceof Error ? e.name : "error");
    return "nothing_due";
  }
}

/** #232: for the refund form — what a deposit order can still refund online and in person. */
export async function depositRefundSplit(tenantId: string, orderId: string): Promise<{ online: number; inPerson: number }> {
  const { gatewayMinor, byHandMinor } = await withTenant(tenantId, (tx) => refundableBySource(tx, orderId));
  return { online: Math.max(0, gatewayMinor) / 100, inPerson: Math.max(0, byHandMinor) / 100 };
}
