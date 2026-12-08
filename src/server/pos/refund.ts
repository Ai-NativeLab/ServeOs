import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import type { db } from "@/db/client";
import { recordAuditEvent } from "@/server/audit/service";
import { publishTenantEvent } from "@/server/realtime/publish";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { money, restockRefundedLines, resolveRestockCapabilities } from "@/server/ordering/service";
import { orders, orderItems, type Order } from "@/server/ordering/schema";
import { branches } from "@/server/branches/schema";
import { orderPayments } from "./tender-schema";
import { refunds, refundLines, refundPayments } from "./refund-schema";
import { resolveAuthorizer } from "./grants";
import { REASON_CODES, type ReasonCode } from "./record-sale";
import { PosRefundError } from "./errors";
import type { Permission } from "@/server/rbac/permissions";
import { isFiscalEnabled, enqueueFiscalDocument } from "@/server/fiscal/enqueue";
import { etaSubmissions } from "@/server/fiscal/schema";
import { notifyFiscalFailure } from "@/server/fiscal/effects";
import { redactedCause } from "@/lib/redacted-cause";
import { computeRefundVat } from "./refund-vat";
import { refundableBySource } from "@/server/payments/deposits/refund-sources";

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The tender methods a refund may move money OUT on (mirrors refund_method enum). */
const REFUND_METHODS = ["cash", "card", "store_credit", "other"] as const;

export type RefundActor = {
  tenantId: string;
  branchId: string;
  actorUserId: string;
  permissions: Permission[];
};

export type RefundLineInput = {
  orderItemId: string;
  quantity: number;
  amount: number;
  restock: boolean;
};

export type RefundPaymentInput = {
  method: "cash" | "card" | "store_credit" | "other";
  amount: number;
  reference?: string;
};

export type RefundInput = {
  orderId: string;
  kind: "full" | "partial";
  lines: RefundLineInput[];
  payments: RefundPaymentInput[];
  reasonCode: ReasonCode;
  reasonText?: string;
  clientRefundId: string;
  shiftId?: string | null;
  grantToken?: string;
  /**
   * #232 review, deposit orders only: where this refund goes back — `online`
   * through the gateway (the online deposit) or `in_person` (money taken by
   * hand, including a card-terminal balance). Omitted, it follows how the
   * order's card money was taken, and is refused when that is ambiguous.
   * Ignored on every other order.
   */
  source?: "online" | "in_person";
};

/**
 * Set ONLY by `@/server/payments/gateway/refunds` after the gateway confirmed
 * the money went back (#49). Never built from a request body: the POS route
 * spreads its body into `RefundInput`, which is exactly why this is a separate
 * argument and not a field there.
 */
export type GatewayRefundRecord = {
  provider: string;
  /** The gateway's own transaction id for the refund — null when it was confirmed by inquiry or by the owner, not by the refund call's answer. */
  processorTxnId: string | null;
  method: "card" | "wallet";
  /**
   * Who authorized it, already resolved by the gateway path BEFORE the money
   * moved. A manager grant is single-use, so resolving it a second time here
   * would refuse a refund the gateway has already made.
   */
  authorizer: string;
  /**
   * The order was cancelled or rejected AFTER its online payment was captured
   * (#49): the money is refunded automatically, so the "a voided order has no
   * settled money" rule — true for every till sale — does not apply.
   */
  allowClosedOrder?: boolean;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The checks that need nothing but the request: reason code, kind, refund
 * payment methods and amounts. Shared with the gateway path
 * (`@/server/payments/gateway/refunds`), which must refuse a bad request
 * BEFORE the gateway is asked to move money.
 */
export function checkRefundRequest(
  input: RefundInput,
  gatewayMethod?: "card" | "wallet",
): { payments: RefundPaymentInput[]; lines: RefundLineInput[]; thisTotal: number } {
  if (!REASON_CODES.includes(input.reasonCode))
    throw new PosRefundError("Unknown reason code");
  if (input.kind !== "full" && input.kind !== "partial")
    throw new PosRefundError("Invalid refund kind");
  const payments = input.payments ?? [];
  const lines = input.lines ?? [];
  if (!payments.length)
    throw new PosRefundError("A refund needs at least one refund payment");
  for (const p of payments) {
    // `wallet` exists only for a gateway refund of an online wallet payment.
    const walletViaGateway = (p.method as string) === "wallet" && gatewayMethod === "wallet";
    if (!REFUND_METHODS.some((m) => m === p.method) && !walletViaGateway)
      throw new PosRefundError("Unknown refund payment method");
    if (!(typeof p.amount === "number" && Number.isFinite(p.amount) && p.amount > 0)) {
      throw new PosRefundError("A refund payment must be a positive number");
    }
  }
  return { payments, lines, thisTotal: round2(payments.reduce((s, p) => s + p.amount, 0)) };
}

/**
 * 1–2 of a refund, inside the caller's transaction: lock the order row (see
 * issueRefund step 1 for why), refuse an order with no settled money, and
 * check the refund's branch belongs to this tenant.
 */
export async function lockRefundableOrder(
  tx: Tx,
  actor: RefundActor,
  orderId: string,
  policy: { allowClosedOrder?: boolean } = {},
): Promise<Order> {
  // 1. SERIALIZE refunds per order. The net-paid ceiling is a read-then-write
  //    under READ COMMITTED; without a row lock two concurrent refunds on the
  //    same order (e.g. a dashboard manager and a POS cashier at the same
  //    moment, with different clientRefundIds) could both read the same
  //    "still refundable" number, both pass the ceiling, and BOTH commit —
  //    over-refunding a sale. Locking the order row first makes the loser
  //    wait, then re-read fresh paid data and reject. It also serializes a
  //    concurrent duplicate clientRefundId onto the refunds_order_client
  //    unique index — the loser becomes an idempotent replay, not a 500.
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for("update").limit(1);
  if (!order) throw new PosRefundError("Unknown order");
  if ((order.status === "cancelled" || order.status === "rejected") && !policy.allowClosedOrder)
    throw new PosRefundError("A voided order has no settled money to refund");
  if (order.paymentStatus === "unpaid" || order.paymentStatus === "pending_verification") {
    throw new PosRefundError("An unpaid order has nothing to refund — void it instead");
  }

  // 2. Branch attribution is owned server-side: the refund's branch must be a
  //    branch of THIS tenant (the FK only proves it exists, which is why a
  //    client-supplied branchId on the dashboard was a hole).
  const [branch] = await tx
    .select({ id: branches.id })
    .from(branches)
    .where(and(eq(branches.id, actor.branchId), eq(branches.tenantId, actor.tenantId)))
    .limit(1);
  if (!branch) throw new PosRefundError("Refund branch does not belong to this tenant");
  return order;
}

/**
 * 4–5 of a refund, inside the caller's transaction and after
 * `lockRefundableOrder`: the net-paid ceiling, every line's ownership and
 * quantity, and a partial refund's lines equal to its payments. Returns the
 * facts the VAT split needs. The gateway path runs this before reserving, so
 * a request it accepts is one `issueRefund` will record.
 */
export async function checkRefundAgainstOrder(
  tx: Tx,
  req: { orderId: string; kind: RefundInput["kind"]; lines: RefundLineInput[]; thisTotal: number },
): Promise<{ netPaid: number; items: (typeof orderItems.$inferSelect)[]; alreadyReturned: Map<string, number> }> {
  const { orderId, kind, lines, thisTotal } = req;
  // 4. Net-paid ceiling. order_payments.amount is the APPLIED amount (change
  //    is a separate column, never subtracted here), so gross = Σ amount.
  //    Net-paid = Σ order_payments − Σ prior refund_payments. This refund's
  //    payments may never push cumulative refunds past it.
  const tenders = await tx.select().from(orderPayments).where(eq(orderPayments.orderId, orderId));
  const prior = await tx
    .select({ refundPayment: refundPayments })
    .from(refundPayments)
    .innerJoin(refunds, eq(refundPayments.refundId, refunds.id))
    .where(eq(refunds.orderId, orderId));
  const netPaid = round2(
    tenders.reduce((s, t) => s + Number(t.amount), 0) -
      prior.reduce((s, r) => s + Number(r.refundPayment.amount), 0),
  );
  if (thisTotal > netPaid + 0.001)
    throw new PosRefundError("Refund exceeds the amount still refundable");

  // 5. Per-line quantity bounds. Applied to ANY refund that names lines (an
  //    itemised full refund included) — "return three of two" is wrong in
  //    every kind. Already-refunded quantities count against the remaining.
  //    Both reads are hoisted out of the loop because step 5b needs the same
  //    two facts — what was sold and what has come back — to split the VAT.
  const items = lines.length
    ? await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId))
    : [];
  const priorLines = lines.length
    ? await tx
        .select({ refundLine: refundLines })
        .from(refundLines)
        .innerJoin(refunds, eq(refundLines.refundId, refunds.id))
        .where(eq(refunds.orderId, orderId))
    : [];
  const alreadyReturned = new Map<string, number>();
  for (const p of priorLines) {
    alreadyReturned.set(
      p.refundLine.orderItemId,
      (alreadyReturned.get(p.refundLine.orderItemId) ?? 0) + p.refundLine.quantity,
    );
  }
  for (const l of lines) {
    const item = items.find((i) => i.id === l.orderItemId);
    if (!item) throw new PosRefundError("Refund line does not belong to this order");
    const already = alreadyReturned.get(l.orderItemId) ?? 0;
    if (l.quantity < 1 || l.quantity > item.quantity - already)
      throw new PosRefundError("Cannot return more than was sold");
  }

  // A partial refund must be line-itemised and its line amounts must equal the
  // tenders (R8). A full refund may be headerless (goodwill) or itemised; the
  // net-paid ceiling above already bounds the money either way.
  if (kind === "partial") {
    if (!lines.length) throw new PosRefundError("A partial refund needs at least one line");
    const lineTotal = round2(lines.reduce((s, l) => s + l.amount, 0));
    if (Math.abs(lineTotal - thisTotal) > 0.001)
      throw new PosRefundError("Refund line amounts must equal the refund payments");
  }
  return { netPaid, items, alreadyReturned };
}

export type RefundResult = {
  refundId: string;
  totalAmount: number;
  paymentStatus: Order["paymentStatus"];
  idempotent: boolean;
};

/**
 * Returns money against a completed, paid sale — full or partial — in ONE
 * withTenant transaction. Idempotent on (orderId, clientRefundId); gated by
 * pos:refund through resolveAuthorizer (a manager grant lets a pos:sell-only
 * cashier refund, captured as authorizedByUserId). The original order is never
 * mutated: only the three refund tables are written plus the DERIVED
 * payment_status on the order. Each refund also stores the VAT it takes back
 * (header and per line — see computeRefundVat), computed once here from the
 * order's stored figures so the fiscal layer reverses a recorded number rather
 * than re-deriving one months later. Any failure rolls back the whole refund —
 * including, for an EG tenant, its fiscal `return_receipt` enqueue (step 10
 * below): unlike the sale path's after-commit, catch-and-log enqueue
 * (record-sale.ts), this one runs INSIDE the refund's own transaction on
 * purpose, because the refund has not yet been handed to a customer.
 */
/**
 * #232: set only by `refundOrder` for a DEPOSIT order. `byHandOnly` bounds this
 * refund by the money taken by hand (tenders with no gateway) less what was
 * already refunded by hand — the online deposit goes back only through the
 * gateway. `allowClosedOrder`: a cancelled deposit order still holds the
 * money the customer paid, and recording its manual refund must be possible.
 */
export type DepositRefundPolicy = { byHandOnly?: boolean; allowClosedOrder?: boolean };

export async function issueRefund(
  actor: RefundActor,
  input: RefundInput,
  gatewayRefund?: GatewayRefundRecord,
  depositPolicy?: DepositRefundPolicy,
): Promise<RefundResult> {
  // Malformed body: a caller that omitted lines/payments gets a clean
  // PosRefundError here — the refund route maps it to 400, never a 500.
  const { payments, lines, thisTotal } = checkRefundRequest(input, gatewayRefund?.method);

  // Authorize BEFORE the transaction. resolveAuthorizer throws PosForbiddenError
  // when the actor lacks pos:refund and has no (valid) grant. RefundActor is
  // structurally a PosAuthorizerContext — no cast needed.
  const authorizer = gatewayRefund
    ? gatewayRefund.authorizer
    : await resolveAuthorizer(
        {
          tenantId: actor.tenantId,
          cashierUserId: actor.actorUserId,
          permissions: actor.permissions,
        },
        "pos:refund",
        input.grantToken,
      );
  const authorizedByUserId =
    authorizer === actor.actorUserId ? null : authorizer;

  // Fiscal (Spec 11): read BEFORE the transaction — same reason as
  // resolveAuthorizer just above, not just the same convention. `withTenant`
  // below holds ONE pool connection for the whole transaction;
  // isFiscalEnabled queries through the global `db`, i.e. a SECOND
  // connection. pg-pool here defaults to max=10 with connectionTimeoutMillis
  // =0 (wait forever for a free connection) — ten concurrent EG refunds each
  // holding their tx's connection while blocked waiting on a second one
  // deadlocks the whole pool permanently. Reading it here, before `tx`
  // exists, means this path only ever holds one connection at a time.
  // `country` is a stable tenant attribute (see isFiscalEnabled's own JSDoc)
  // so a pre-transaction read is not a staleness risk. DO NOT move this back
  // inside the transaction.
  const fiscalEnabled = await isFiscalEnabled(actor.tenantId);

  // Restock capability (round 2 Task 10a): read BEFORE the transaction, for
  // EXACTLY the reason above and not merely alongside it. `restockRefundedLines`
  // used to resolve this itself, deep inside the tx — `getTenantById` through
  // the global `db`, a second pool connection taken while this request's
  // `withTenant` still holds its own — so the deadlock the fiscal hoist closed
  // stayed open one call further down. It survived that sweep because it is
  // TRANSITIVE and NARROWER: the read is two calls from this file and only
  // happens on a refund carrying at least one restockable line, so nothing here
  // looked like a database read and most refunds never reached it.
  //
  // Resolved UNCONDITIONALLY rather than behind the same "any restockable line?"
  // gate. The gate still exists where it belongs — inside `restockRefundedLines`,
  // which returns before touching `caps` when there is nothing to restock — and
  // duplicating it here would buy one skipped tenant read on a cold path at the
  // cost of a second copy of the condition that decides whether stock moves.
  // `cancelOrderByToken` resolves its caps the same unconditional way.
  //
  // Vertical is a stable tenant attribute, so a pre-transaction read is not a
  // staleness risk. DO NOT move this back inside the transaction.
  const restockCaps = await resolveRestockCapabilities(actor.tenantId);

  const result = await withTenant(actor.tenantId, async (tx) => {
    // 1–2. Lock the order row and check it and the branch — see
    //      `lockRefundableOrder`.
    const order = await lockRefundableOrder(tx, actor, input.orderId, {
      allowClosedOrder: gatewayRefund?.allowClosedOrder || depositPolicy?.allowClosedOrder,
    });

    // 3. Idempotency — INSIDE withTenant because refunds is RLS-scoped (unlike
    //    pos_order_receipts, which has no RLS and is checked outside). The order
    //    is already locked, so a replay observes the settled state.
    const [dup] = await tx
      .select()
      .from(refunds)
      .where(
        and(
          eq(refunds.orderId, input.orderId),
          eq(refunds.clientRefundId, input.clientRefundId),
        ),
      )
      .limit(1);
    if (dup) {
      return {
        refundId: dup.id,
        totalAmount: Number(dup.totalAmount),
        paymentStatus: order.paymentStatus,
        idempotent: true,
        fiscalFollowUp: "none" as RefundFiscalFollowUp,
      };
    }

// 4–5. Net-paid ceiling, per-line ownership and quantity bounds, and a
    //      partial refund's lines equal to its payments — see
    //      `checkRefundAgainstOrder`, which the gateway path also runs BEFORE
    //      any money moves at the gateway.
    const { netPaid, items, alreadyReturned } = await checkRefundAgainstOrder(tx, {
      orderId: input.orderId, kind: input.kind, lines, thisTotal,
    });
    if (depositPolicy?.byHandOnly) {
      const { byHandMinor } = await refundableBySource(tx, input.orderId);
      if (Math.round(thisTotal * 100) > byHandMinor) {
        throw new PosRefundError("Refund exceeds what was paid in person (or by transfer) that is still refundable — the online deposit is refunded by card");
      }
    }

    // 5b. The VAT this refund takes back, computed from the order's STORED
    //     figures now that the line amounts are settled. The math itself lives
    //     in `./refund-vat` as PURE functions — this reads the rows they need
    //     (including every earlier refund's stored VAT) and passes them in.
    //     `netPaid` is the balance outstanding immediately before this refund,
    //     the same figure the ceiling above enforces, so a goodwill full refund
    //     scales against what was actually still owed back.
    const priorRefundVat = await tx
      .select({ vatAmount: refunds.vatAmount })
      .from(refunds)
      .where(eq(refunds.orderId, input.orderId));
    const { headerVat, lineVats } = computeRefundVat({
      order,
      kind: input.kind,
      lines: lines.map((l) => ({ orderItemId: l.orderItemId, quantity: l.quantity, amount: money(l.amount) })),
      items,
      alreadyReturned,
      priorVatAmounts: priorRefundVat.map((r) => r.vatAmount),
      thisTotal: money(thisTotal),
      outstanding: money(netPaid),
    });

    // 6. Insert header → lines → payments. All-or-nothing inside withTenant.
    const [refund] = await tx
      .insert(refunds)
      .values({
        tenantId: actor.tenantId,
        orderId: input.orderId,
        branchId: actor.branchId,
        kind: input.kind,
        reasonCode: input.reasonCode,
        reasonText: input.reasonText ?? null,
        totalAmount: money(thisTotal),
        vatAmount: headerVat,
        byUserId: actor.actorUserId,
        authorizedByUserId,
        shiftId: input.shiftId ?? null,
        clientRefundId: input.clientRefundId,
      })
      .returning();

    if (lines.length) {
      await tx.insert(refundLines).values(
        lines.map((l, i) => ({
          tenantId: actor.tenantId,
          refundId: refund.id,
          orderItemId: l.orderItemId,
          quantity: l.quantity,
          amount: money(l.amount),
          vatAmount: lineVats[i],
          restock: l.restock,
        })),
      );
    }
    await tx.insert(refundPayments).values(
      payments.map((p) => ({
        tenantId: actor.tenantId,
        refundId: refund.id,
        method: gatewayRefund ? gatewayRefund.method : p.method,
        amount: money(p.amount),
        reference: p.reference ?? null,
        takenByUserId: actor.actorUserId,
        gatewayProvider: gatewayRefund?.provider ?? null,
        processorTxnId: gatewayRefund?.processorTxnId ?? null,
      })),
    );

    // 7. Restock each restock=true line (integer fallback now; Spec 8's
    //    refund_restock ledger is the forward path — no issueRefund change).
    //    NOTE for merge coordination: feat/inventory-core-and-recipes reworks
    //    stock math — this restock path must be realigned to the new inventory
    //    core when that branch lands, or line restocks will double-count.
    await restockRefundedLines(tx, lines, restockCaps);

    // 8. payment_status is DERIVED from the math, never set by hand. If this
    //    refund clears net-paid, the order is fully refunded; else partially.
    const paymentStatus: Order["paymentStatus"] =
      round2(netPaid - thisTotal) <= 0.001 ? "refunded" : "partially_refunded";
    await tx
      .update(orders)
      .set({ paymentStatus, updatedAt: new Date() })
      .where(eq(orders.id, input.orderId));

    // 8b. Fiscal family of the sale being refunded (EG + ETA-active only) — see
    //     step 10 for what each answer does. Read here so the audit event below
    //     records which fiscal consequence this refund had.
    const fiscalFollowUp: RefundFiscalFollowUp = fiscalEnabled
      ? await refundFiscalFollowUp(tx, actor.tenantId, input.orderId)
      : "none";

    // 9. Audit — DIRECT recordAuditEvent, same tx, so the refund.issued row
    //    commits/rolls back with the refund. The audit chain is live on-branch
    //    (unlike the plan's seam premise), so this matches record-sale's
    //    sale.recorded pattern rather than a settable emitter. RefundActor has
    //    no device fingerprint (a refund may come from a dashboard user, #112/
    //    #115), so the canonical empty fingerprint is used; attribution is the
    //    actor id, with the manager who authorized captured in metadata.
    await recordAuditEvent(
      {
        tenantId: actor.tenantId,
        branchId: actor.branchId,
        actorUserId: actor.actorUserId,
        fingerprint: emptyFingerprint(),
      },
      {
        action: "refund.issued",
        entityType: "refund",
        entityId: refund.id,
        summary: `Refund ${money(thisTotal)} (${input.kind}) — ${input.reasonCode}`,
        metadata: {
          orderId: input.orderId,
          kind: input.kind,
          totalAmount: money(thisTotal),
          reasonCode: input.reasonCode,
          paymentStatus,
          byUserId: actor.actorUserId,
          authorizedByUserId,
          // Only on a fiscal tenant, so every other tenant's event is unchanged.
          ...(fiscalEnabled ? { fiscalFollowUp } : {}),
        },
      },
      tx,
    );

    // 10. Fiscal (Spec 11): enqueue a pending return_receipt IN THIS SAME
    //     transaction, atomic with the refund — deliberately unlike the sale
    //     path (record-sale.ts), whose enqueue runs AFTER commit and
    //     swallows its own errors. Here a failed insert rolls the refund
    //     back WITH it, which is correct: unlike a completed sale, this
    //     refund has not yet been handed to a customer, so refusing the
    //     whole operation on a fiscal-write failure is safe and keeps "a
    //     refund exists" and "its fiscal record was durably queued" from
    //     ever diverging. docType is `return_receipt` — the addendum's B2C
    //     refund document (see eta_submissions' JSDoc) — never `credit_note`,
    //     which stays reserved for the deferred B2B e-invoice correction.
    //     `fiscalEnabled` was read ABOVE the transaction (pool-deadlock
    //     avoidance — see that comment); only the WRITE belongs in here.
    //
    //     FAMILY-AWARE (step 8b). A return receipt references the sale's
    //     ORIGINAL e-receipt, so it is only enqueued when one exists:
    //       - "return_receipt": the sale was filed as an e-receipt.
    //       - "credit_note_required": the sale was filed as a B2B tax invoice.
    //         Its correction is a CREDIT NOTE, which ServeOS does not build yet
    //         (the worker leaves `credit_note` rows inert). The row is still
    //         queued — `pending`, docType `credit_note` — because it is the
    //         durable, visible record that a credit note is owed: it shows on the
    //         fiscal dashboard's submissions feed (and ages into "overdue"), and
    //         the owner is alerted after commit. A `return_receipt` here would
    //         wait forever on a parent receipt that does not exist.
    //       - "none": the sale has NO fiscal document (rung before fiscal was
    //         enabled/activated): there is nothing to reverse, so nothing is
    //         queued.
    if (fiscalFollowUp === "return_receipt") {
      await enqueueFiscalDocument({ tenantId: actor.tenantId }, { docType: "return_receipt", refundId: refund.id }, tx);
    } else if (fiscalFollowUp === "credit_note_required") {
      await enqueueFiscalDocument({ tenantId: actor.tenantId }, { docType: "credit_note", refundId: refund.id }, tx);
    }

    return {
      refundId: refund.id,
      totalAmount: thisTotal,
      paymentStatus,
      idempotent: false,
      fiscalFollowUp,
    };
  });

  // The owner alert for a refund of a B2B-invoiced sale. AFTER commit and
  // best-effort: the refund and its `credit_note` row are already durable, and
  // a notification failure must never fail a refund the customer has been given.
  if (!result.idempotent && result.fiscalFollowUp === "credit_note_required") {
    console.warn(`[fiscal] refund ${result.refundId} on order ${input.orderId} (tenant ${actor.tenantId}) needs a B2B credit note — queued as credit_note, not filed automatically`);
    try {
      await notifyFiscalFailure({ tenantId: actor.tenantId }, {
        title: "Credit note required",
        body: `A refund was issued on a sale filed with ETA as a tax invoice. ETA needs a credit note for it, which ServeOS does not file automatically yet — it is listed as a pending credit_note on the Fiscal page.`,
        entityType: "refund",
        entityId: result.refundId,
        targets: [{ role: "owner" }],
        channels: ["in_app"],
      });
    } catch (err) {
      console.error(`[fiscal] credit-note alert failed for refund ${result.refundId} (refund unaffected)`, redactedCause(err));
    }
  }

  // Post-commit, and only for a refund that actually happened: the sale's row
  // and the stock it put back both moved, and neither screen should wait out a
  // poll to hear it.
  if (!result.idempotent) {
    await publishTenantEvent(actor.tenantId, { type: "orders.changed", entityIds: [input.orderId] });
    await publishTenantEvent(actor.tenantId, { type: "stock.changed", entityIds: [input.orderId] });
  }
  return {
    refundId: result.refundId,
    totalAmount: result.totalAmount,
    paymentStatus: result.paymentStatus,
    idempotent: result.idempotent,
  };
}

/** What a fiscal tenant's refund owes ETA — see `issueRefund` step 10. */
type RefundFiscalFollowUp = "return_receipt" | "credit_note_required" | "none";

/**
 * The document family the refunded sale was filed under, read on the refund's
 * own transaction (RLS-scoped, no second connection). An invoice anywhere in
 * the order's history wins: the one permitted family switch (every receipt
 * rejected, then invoiced — `requestB2bInvoice`) leaves rejected receipt rows
 * behind, and the sale's live document is then the invoice.
 */
async function refundFiscalFollowUp(
  tx: Tx,
  tenantId: string,
  orderId: string,
): Promise<RefundFiscalFollowUp> {
  const rows = await tx
    .select({ docType: etaSubmissions.docType })
    .from(etaSubmissions)
    .where(and(eq(etaSubmissions.tenantId, tenantId), eq(etaSubmissions.orderId, orderId)));
  if (rows.some((r) => r.docType === "e_invoice")) return "credit_note_required";
  if (rows.some((r) => r.docType === "e_receipt")) return "return_receipt";
  return "none";
}
