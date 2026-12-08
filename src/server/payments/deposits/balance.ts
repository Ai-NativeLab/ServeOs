import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { publishTenantEvent } from "@/server/realtime/publish";
import { orders, type Order } from "@/server/ordering/schema";
import { OrderNotFoundError } from "@/server/ordering/errors";
import { orderPayments, COLLECTED_VIA, type CollectedVia, type OrderPayment } from "@/server/pos/tender-schema";
import { users } from "@/server/auth/schema";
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
 * #232 review: the balance still due on every OPEN deposit order in `list`
 * (deposit confirmed, not fully paid, not cancelled) — the deposit and any
 * partial till tenders counted — in ONE query for the whole list. For the
 * dashboard orders list and the till's queue. Orders without a balance are
 * absent from the map.
 */
export async function orderBalances(
  tenantId: string,
  list: Pick<Order, "id" | "total" | "depositAmount" | "paymentStatus" | "status">[],
): Promise<Map<string, string>> {
  const open = list.filter((o) => o.depositAmount !== null && o.paymentStatus === "partially_paid" && o.status !== "cancelled" && o.status !== "rejected");
  const balances = new Map<string, string>();
  if (open.length === 0) return balances;
  const rows = await withTenant(tenantId, (tx) => tx
    .select({ orderId: orderPayments.orderId, amount: orderPayments.amount })
    .from(orderPayments)
    .where(inArray(orderPayments.orderId, open.map((o) => o.id))));
  for (const o of open) {
    const balance = balanceDue(o.total, rows.filter((r) => r.orderId === o.id).map((r) => r.amount));
    if (Number(balance) > 0) balances.set(o.id, balance);
  }
  return balances;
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
  /** How the money reached the store. Never plain counter cash: that is taken at the till, in a shift. */
  collectedVia: CollectedVia;
  /** Required: who or what to check it against (the courier's name, the transfer or terminal slip number). */
  reference: string;
  /** Idempotency key: a resubmitted form records nothing twice. */
  clientPaymentId: string;
};

/**
 * The tender method a dashboard collection is stored under. Only a card
 * terminal slip is a card payment; a courier's cash, a bank transfer and
 * anything else are `other` — so nothing recorded here reads as counter cash
 * in any by-method sum, and nothing here belongs to a drawer.
 */
const TENDER_METHOD: Record<CollectedVia, "card" | "other"> = {
  courier: "other", bank_transfer: "other", card_terminal: "card", other: "other",
};

/**
 * Records the balance of a deposit order as ONE tender of exactly the server's
 * balance (never an amount the client typed) and marks the order paid. Staff
 * with `orders:manage` (checked at the action), as "mark paid" is.
 *
 * #232 review: this is money taken OUTSIDE the till (no shift, no X/Z
 * report), so it says how it came in and carries a reference to check it
 * against; it is listed in the daily "collected outside the till" report.
 * Cash at the counter goes through the till (`addTender`) instead.
 */
export async function recordBalancePayment(
  actor: { tenantId: string; userId: string; fingerprint?: AuditFingerprint },
  input: RecordBalanceInput,
): Promise<{ orderId: string; amount: string; idempotent: boolean }> {
  if (!COLLECTED_VIA.includes(input.collectedVia)) throw new BalanceNotRecordableError("method_invalid");
  const reference = input.reference?.trim().slice(0, 200) ?? "";
  if (!reference) throw new BalanceNotRecordableError("reference_required");
  if (!input.clientPaymentId?.trim()) throw new Error("clientPaymentId is required");
  const method = TENDER_METHOD[input.collectedVia];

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
      tenantId: actor.tenantId, orderId: order.id, method, amount, reference,
      takenByUserId: actor.userId, shiftId: null, clientPaymentId: input.clientPaymentId,
      collectedVia: input.collectedVia,
    });
    await tx.update(orders).set({ paymentStatus: "paid", updatedAt: new Date() }).where(eq(orders.id, order.id));
    await recordAuditEvent(
      { tenantId: actor.tenantId, branchId: order.branchId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: "payment.balance_recorded", entityType: "order", entityId: order.id,
        summary: `Balance ${amount} recorded for order #${order.orderNumber} (${input.collectedVia.replace("_", " ")}, outside the till)`,
        metadata: { amount, method, collectedVia: input.collectedVia, reference, deposit: order.depositAmount, total: order.total },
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

export type OutsideTillRow = {
  tenderId: string;
  orderId: string;
  orderNumber: number;
  amount: string;
  collectedVia: CollectedVia;
  reference: string | null;
  recordedBy: string | null;
  recordedAt: Date;
};

/**
 * #232 review: the daily "collected outside the till" report — every balance
 * recorded on the dashboard on `day` (YYYY-MM-DD in the store's timezone).
 * None of this money is in a shift or an X/Z report, so this list is where
 * the owner reconciles it (the courier's cash, the transfers, the terminal).
 */
export async function listCollectedOutsideTill(tenantId: string, day: string, timeZone: string): Promise<OutsideTillRow[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("day must be YYYY-MM-DD");
  const rows = await withTenant(tenantId, (tx) => tx
    .select({
      tenderId: orderPayments.id, orderId: orderPayments.orderId, orderNumber: orders.orderNumber, amount: orderPayments.amount,
      collectedVia: orderPayments.collectedVia, reference: orderPayments.reference, recordedBy: users.name, recordedAt: orderPayments.createdAt,
    })
    .from(orderPayments)
    .innerJoin(orders, eq(orders.id, orderPayments.orderId))
    .leftJoin(users, eq(users.id, orderPayments.takenByUserId))
    .where(and(
      isNotNull(orderPayments.collectedVia),
      sql`(${orderPayments.createdAt} AT TIME ZONE ${timeZone})::date = ${day}::date`,
    ))
    .orderBy(asc(orderPayments.createdAt)));
  return rows.map((r) => ({ ...r, collectedVia: r.collectedVia as CollectedVia }));
}
