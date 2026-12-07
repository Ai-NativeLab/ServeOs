import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { publishTenantEvent } from "@/server/realtime/publish";
import { orders, type Order } from "@/server/ordering/schema";
import { OrderNotFoundError } from "@/server/ordering/errors";
import { orderPayments, type OrderPayment } from "@/server/pos/tender-schema";
import { isFiscalEnabled } from "@/server/fiscal/enqueue";
import { enqueueAndFinalizeReceipt } from "@/server/fiscal/finalize";
import { redactedCause } from "@/lib/redacted-cause";
import { balanceDue } from "@/lib/deposit";
import { BalanceNotRecordableError } from "./errors";

/**
 * The balance of a deposit order (#232, design §4): what is still owed after
 * the deposit, collected on delivery or pickup and recorded here or at the till
 * (`addTender`). Recording it completes the payment and files the order's one
 * e-receipt (design §6).
 */

const sum = (tenders: Pick<OrderPayment, "amount">[]) => tenders.map((t) => t.amount);

export async function getOrderBalance(tenantId: string, orderId: string): Promise<{ total: string; paid: string; balance: string; deposit: string | null }> {
  return withTenant(tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw new OrderNotFoundError();
    const tenders = await tx.select({ amount: orderPayments.amount }).from(orderPayments).where(eq(orderPayments.orderId, orderId));
    const balance = balanceDue(order.total, sum(tenders));
    return { total: order.total, paid: balanceDue(order.total, [balance]), balance, deposit: order.depositAmount };
  });
}

/**
 * HOOK for the courier package (there are no couriers on this base): the cash a
 * courier collects on delivery is the BALANCE, never the total — the deposit
 * was already paid.
 */
export function cashToCollect(order: Pick<Order, "total">, tenders: Pick<OrderPayment, "amount">[]): string {
  return balanceDue(order.total, sum(tenders));
}

export type RecordBalanceInput = {
  orderId: string;
  method: "cash" | "card" | "other";
  reference?: string;
  /** Idempotency key: a resubmitted form records nothing twice. */
  clientPaymentId: string;
};

/**
 * Records the balance of a deposit order as ONE tender of exactly the server's
 * balance (never an amount the client typed) and marks the order paid. Staff
 * with `orders:manage` (checked at the action), as "mark paid" is.
 */
export async function recordBalancePayment(
  actor: { tenantId: string; userId: string; fingerprint?: AuditFingerprint },
  input: RecordBalanceInput,
): Promise<{ orderId: string; amount: string; idempotent: boolean }> {
  if (!["cash", "card", "other"].includes(input.method)) throw new Error(`unknown balance method ${String(input.method)}`);
  if (!input.clientPaymentId?.trim()) throw new Error("clientPaymentId is required");

  const result = await withTenant(actor.tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, input.orderId)).for("update").limit(1);
    if (!order) throw new OrderNotFoundError();
    if (order.depositAmount === null) throw new BalanceNotRecordableError("not_deposit");

    const [already] = await tx.select().from(orderPayments)
      .where(and(eq(orderPayments.orderId, order.id), eq(orderPayments.clientPaymentId, input.clientPaymentId))).limit(1);
    if (already) return { orderId: order.id, amount: already.amount, idempotent: true };

    if (order.status === "cancelled" || order.status === "rejected") throw new BalanceNotRecordableError("closed");
    if (order.paymentStatus === "unpaid" || order.paymentStatus === "pending_verification") throw new BalanceNotRecordableError("deposit_unconfirmed");
    if (order.paymentStatus !== "partially_paid") throw new BalanceNotRecordableError("already_paid");

    const tenders = await tx.select({ amount: orderPayments.amount }).from(orderPayments).where(eq(orderPayments.orderId, order.id));
    const amount = balanceDue(order.total, sum(tenders));
    if (Number(amount) <= 0) throw new BalanceNotRecordableError("already_paid");

    await tx.insert(orderPayments).values({
      tenantId: actor.tenantId, orderId: order.id, method: input.method, amount,
      reference: input.reference?.trim().slice(0, 200) || null,
      takenByUserId: actor.userId, shiftId: null, clientPaymentId: input.clientPaymentId,
    });
    await tx.update(orders).set({ paymentStatus: "paid", updatedAt: new Date() }).where(eq(orders.id, order.id));
    await recordAuditEvent(
      { tenantId: actor.tenantId, branchId: order.branchId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: "payment.balance_recorded", entityType: "order", entityId: order.id,
        summary: `Balance ${amount} recorded for order #${order.orderNumber} (${input.method})`,
        metadata: { amount, method: input.method, deposit: order.depositAmount, total: order.total },
        actorType: "user",
      },
      tx,
    );
    return { orderId: order.id, amount, idempotent: false };
  });

  if (!result.idempotent) {
    await publishTenantEvent(actor.tenantId, { type: "orders.changed", entityIds: [result.orderId] });
    await fileReceiptAfterFullPayment(actor.tenantId, result.orderId);
  }
  return result;
}

/**
 * Design §6: a deposit order's ONE e-receipt is filed when it becomes fully
 * paid (the sweep skips it while partially paid). After commit and never
 * thrown — the `recordSale` rule: money already taken is never undone by
 * fiscal logic; the sweep is the backstop.
 */
export async function fileReceiptAfterFullPayment(tenantId: string, orderId: string): Promise<void> {
  try {
    if (await isFiscalEnabled(tenantId)) await enqueueAndFinalizeReceipt({ tenantId }, orderId);
  } catch (err) {
    console.error(`[fiscal] enqueue at full payment failed for tenant ${tenantId} order ${orderId} (payment unaffected)`, redactedCause(err));
  }
}
