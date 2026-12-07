import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { placeOrder, money, type PlaceOrderLine, type LineSnapshot } from "@/server/ordering/service";
import { orders } from "@/server/ordering/schema";
import { users } from "@/server/auth/schema";
import type { Permission } from "@/server/rbac/permissions";
import { posOrderReceipts, posSyncEventReceipts } from "./schema";
import { orderPayments, posAdjustmentEvents } from "./tender-schema";
import { posShifts, type PosShift } from "./shift-schema";
import { findOpenShift } from "./shifts";
import { resolveAuthorizer } from "./grants";
import type { SyncReceipt } from "./sync-receipt";
import { NoOpenShiftError, PaymentNeedsVerificationError, PosForbiddenError, PosSaleError } from "./errors";
import type { PosCashierContext } from "./require-cashier";
import { recordAuditEvent } from "@/server/audit/service";
import { isFiscalEnabled } from "@/server/fiscal/enqueue";
import { redactedCause } from "@/lib/redacted-cause";
import { enqueueAndFinalizeInvoice, enqueueAndFinalizeReceipt } from "@/server/fiscal/finalize";
// TYPE-ONLY, so nothing from the fiscal schema module is added to the sale
// path's runtime graph — the buyer is carried verbatim and never parsed here.
import type { EtaSubmissionBuyer } from "@/server/fiscal/schema";
import type { AppliedPromotion } from "@/lib/promotions";
import { couponNeedsManager } from "@/server/promotions";
import { getTenantById } from "@/server/tenancy";
import { isValidCustomerPhone, type CountryCode } from "@/lib/phone";
import { earnForOrderTx } from "@/server/loyalty/service";
import { redeemSaleLoyaltyTx } from "@/server/loyalty/claims";
import { walletKey } from "@/server/loyalty/ledger";

export const REASON_CODES = [
  "staff_meal", "comp_service", "promo", "manager_discretion",
  "wrong_item", "customer_changed_mind", "other",
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export type TenderInput = {
  clientPaymentId: string;
  /** `store_credit` / `points` only through a loyalty claim (G13, spec §6). */
  method: "cash" | "card" | "other" | "store_credit" | "points";
  amount: number;
  tipAmount?: number;
  tenderedAmount?: number;
  reference?: string;
};

export type RecordSaleInput = {
  clientOrderId: string;
  lines: PlaceOrderLine[];
  orderDiscountAmount?: number;
  orderDiscountReason?: ReasonCode;
  expectedTotal: number;
  payments: TenderInput[];
  grants?: { permission: Permission; token: string }[];
  notes?: string;
  /** Replay-only shift resolution: the id the device minted while opening the
   *  drawer offline. When set, the drawer is resolved by (deviceId,
   *  clientShiftId) instead of "whichever shift is open" — see
   *  resolveReplayShift. Ignored (findOpenShift governs) when absent. */
  clientShiftId?: string;
  /** Replay-only: the server shiftId, for a sale replaying against a shift
   *  that was opened online (so it never had a clientShiftId). */
  shiftId?: string;
  /** Till-wins replay (offline-sync design doc). Forwarded verbatim into
   *  placeOrder's own `replay` input — see PlaceOrderInput.replay for what
   *  it does to line validation, `now`, and the TOTAL_MISMATCH check. */
  replay?: {
    occurredAt: Date; lineSnapshots: LineSnapshot[]; catalogVersion?: number; appliedPromotions?: AppliedPromotion[];
    /** The claim the online till took when the coupon was applied (review #1).
     *  Redeemable only by THIS device — the device id is added here, from the
     *  authenticated context, never from the event. */
    couponClaimId?: string;
  };
  /** A coupon the cashier applied (#225). Live sales: evaluated by placeOrder.
   *  Replay: the till's `replay.appliedPromotions` decide; this is informational. */
  couponCode?: string;
  /**
   * Replay-only substitute for a live grant token: a live cashier/grant token
   * cannot exist after the outage that produced this event, so a synced
   * discount names its manager directly. Validated in-tenant below; ignored
   * unless `replay` is set — recordSale is the enforcement point, so even a
   * caller upstream that forgets to strip this from live input can't use it
   * to forge an authorizer.
   */
  authorizedByUserId?: string;
  /** Sync-ingest bookkeeping only (Task 6b) — recordSale's own idempotency is
   *  clientOrderId (below), never this. Written atomically with the sale so
   *  (a) a concurrent duplicate ingest has something to race on beyond
   *  pos_order_receipts_device_client, and (b) lastReceiptSeq's ordering-gap
   *  watermark advances for sale events the same as every other synced type. */
  syncReceipt?: SyncReceipt;
  /**
   * THE BUSINESS BUYER, CAPTURED AT THE TILL — and the field that decides which
   * FAMILY of fiscal document this sale is declared as.
   *
   * Present ⇒ the sale is filed with ETA as an `e_invoice` (a tax invoice naming
   * this receiver) INSTEAD of an `e_receipt`. Absent ⇒ nothing whatsoever
   * changes: the receipt path is byte-identical to what it was before this field
   * existed, which is the regression pin this task carries.
   *
   * ONE SALE, ONE DOCUMENT FAMILY. "Instead of", never "as well as" — two
   * accepted documents for one sale is that sale declared twice in the
   * taxpayer's ETA filings. Task 4's ladder enforces the rule at the dashboard,
   * where a receipt already exists; this field is the SOURCE-SIDE guarantee, and
   * the reconciliation sweep is the third leg (see `reconcileMissingReceipts`).
   *
   * NOT VALIDATED HERE — see `enqueueAndFinalizeInvoice`'s JSDoc for why zod
   * stays off the sale path, where the shape IS checked, and what a malformed
   * buyer costs (a visible `failed` invoice row; never a silent B2C receipt).
   * The field is carried verbatim into `eta_submissions.buyer_json`.
   *
   * REPLAY-SAFE BY CONSTRUCTION: an offline sale carries this inside its own
   * `sale.recorded` payload, so a B2B sale rung during an outage is still a B2B
   * sale when it syncs (`sync-ingest.handleSaleRecorded`). It is NOT a
   * replay-only field and needs no stripping at the live route — a caller
   * naming a buyer is asking for a tax invoice, which is what the till asks for.
   */
  buyer?: EtaSubmissionBuyer;
  /**
   * Loyalty (G13, #251): the customer's phone, looked up at the till. The
   * sale is recorded against it and EARNS points when it is recorded paid —
   * including on replay, which is how an offline sale earns (spec §6).
   */
  loyalty?: { phone: string; claimId?: string };
};

export type SaleReceipt = {
  orderId: string;
  orderNumber: string;
  total: number;
  paidAmount: number;
  changeAmount: number;
  /** A till sale or tender only ever lands on an order whose money the till
   *  owns; an offline-unverified order is refused (PaymentNeedsVerificationError). */
  paymentStatus: "paid" | "partially_paid";
  idempotent: boolean;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Resolves the drawer a replayed sale stamps its tenders against: by the
 * client-minted shift id if the shift was opened offline, or by the server
 * id if it was opened online. Unlike findOpenShift, this does not filter on
 * status = 'open' — a shift the device closed before this event's turn to
 * replay is still the right drawer, just closed (see shiftClosedAtReplay).
 */
async function resolveReplayShift(
  tenantId: string,
  deviceId: string,
  ref: { clientShiftId?: string; shiftId?: string },
): Promise<PosShift | null> {
  return withTenant(tenantId, async (tx) => {
    if (ref.clientShiftId) {
      const [s] = await tx.select().from(posShifts)
        .where(and(eq(posShifts.deviceId, deviceId), eq(posShifts.clientShiftId, ref.clientShiftId)))
        .limit(1);
      if (s) return s;
    }
    if (ref.shiftId) {
      const [s] = await tx.select().from(posShifts)
        .where(and(eq(posShifts.deviceId, deviceId), eq(posShifts.id, ref.shiftId)))
        .limit(1);
      if (s) return s;
    }
    return null;
  });
}

export async function recordSale(ctx: PosCashierContext, input: RecordSaleInput): Promise<SaleReceipt> {
  // Idempotency: a retried submit returns the original sale rather than
  // charging the customer twice. `pos_order_receipts` has no RLS.
  const [existing] = await db
    .select()
    .from(posOrderReceipts)
    .where(and(
      eq(posOrderReceipts.deviceId, ctx.deviceId),
      eq(posOrderReceipts.clientOrderId, input.clientOrderId),
    ))
    .limit(1);

  if (existing) {
    const [order] = await withTenant(ctx.tenantId, (tx) =>
      tx.select().from(orders).where(eq(orders.id, existing.orderId)).limit(1),
    );
    const tenders = await db.select().from(orderPayments).where(eq(orderPayments.orderId, existing.orderId));
    const paidAmount = round2(tenders.reduce((s, t) => s + Number(t.amount), 0));
    return {
      orderId: existing.orderId,
      orderNumber: existing.orderNumber,
      total: Number(order.total),
      paidAmount,
      changeAmount: round2(tenders.reduce((s, t) => s + Number(t.changeAmount ?? 0), 0)),
      paymentStatus: order.paymentStatus === "paid" ? "paid" : "partially_paid",
      idempotent: true,
    };
  }

  // Cash must land in an accounted drawer. Resolve the device's shift once,
  // before placeOrder, so a refusal leaves no orphan order behind. Card/other
  // tenders are allowed with no shift and simply carry a null shiftId.
  //
  // A replayed sale names its own drawer (clientShiftId, or shiftId if that
  // drawer was opened online) instead of asking "whichever shift is open" —
  // by the time the queue drains, the device may have opened a new one, or
  // this one may have since closed. Live sales are unaffected: none of these
  // fields is ever set outside the replay path.
  //
  // Replay is what the CALLER declares (`replay`/`syncReceipt`), not what the
  // input happens to reference: keyed off the shift reference alone, a
  // replayed sale that carried no reference fell through to findOpenShift and
  // landed in whichever drawer happened to be open at ingest time.
  const isReplay = Boolean(input.replay || input.syncReceipt);
  const namesShift = Boolean(input.clientShiftId || input.shiftId);
  const byName = isReplay || namesShift;
  const shift = byName
    ? await resolveReplayShift(ctx.tenantId, ctx.deviceId, input)
    : await findOpenShift(ctx.tenantId, ctx.deviceId);
  // Live, this is the guard that keeps cash out of an unaccounted drawer. On
  // replay it must NOT fire: the cash is already in a physical drawer and the
  // sale is a fact being reported, so refusing it here would veto the till and
  // — because the halt is sticky — freeze every event queued behind it. The
  // unresolved drawer is flagged instead (shiftUnresolvedAtReplay below).
  if (!isReplay && !shift && input.payments.some((p) => p.method === "cash")) {
    throw new NoOpenShiftError();
  }
  // Tolerated, not refused: the drawer this sale belongs to may have closed
  // before its turn to replay. The tender still lands against it; the flag
  // below tells the audit trail (and Spec 7 reconciliation) it arrived late.
  const shiftClosedAtReplay = byName && shift?.status === "closed";
  // The drawer this sale names does not exist on this device — the
  // shift.opened never landed, or the device re-paired. The sale is still
  // recorded (till-wins), but a null shiftId silently drops it from the
  // Z-report, so it is flagged rather than left to be noticed at close.
  const shiftUnresolvedAtReplay = byName && !shift;

  // Authorize every discount BEFORE writing anything. resolveAuthorizer throws
  // PosForbiddenError when the cashier lacks the permission and has no grant.
  const grantFor = (p: Permission) => input.grants?.find((g) => g.permission === p)?.token;
  const hasLineDiscount = input.lines.some((l) => (l.discountAmount ?? 0) > 0);
  const hasOrderDiscount = (input.orderDiscountAmount ?? 0) > 0;
  let discountAuthorizer: string | null = null;
  // True only when the replay authorizer resolved below turns out to be a
  // manager deactivated sometime between the sale and this ingest — the
  // authorization stands (it was valid at the till, when it happened), but
  // the audit trail carries the flag rather than staying silent about it.
  let discountAuthorizerDeactivated = false;
  if (hasLineDiscount || hasOrderDiscount) {
    if (input.replay && input.authorizedByUserId) {
      const [authorizer] = await db.select({ id: users.id, status: users.status }).from(users)
        .where(and(eq(users.id, input.authorizedByUserId), eq(users.tenantId, ctx.tenantId)))
        .limit(1);
      if (!authorizer) throw new PosForbiddenError("pos:discount");
      discountAuthorizer = authorizer.id;
      discountAuthorizerDeactivated = authorizer.status !== "active";
    } else {
      discountAuthorizer = await resolveAuthorizer(ctx, "pos:discount", grantFor("pos:discount"));
    }
  }

  // A coupon is a discount (review #3): it needs the same pos:discount
  // authorisation, unless the merchant marked it "cashier may apply". Live,
  // a missing authorisation refuses the sale like a manual discount does.
  // Replayed, it is flagged, never refused — the cashier was offline, the
  // customer has paid, and the till enforced it at the counter (the same
  // "flag, never veto" rule as resolveOfflineAuthorizer).
  const claimedCoupon = input.replay?.appliedPromotions?.find((p) => p.code);
  const couponNeedsAuth = (input.replay ? claimedCoupon !== undefined : Boolean(input.couponCode))
    && await couponNeedsManager(ctx.tenantId, input.replay ? { promotionId: claimedCoupon!.promotionId } : { code: input.couponCode });
  let couponAuthorizer: string | null = null;
  if (couponNeedsAuth) {
    if (discountAuthorizer) {
      couponAuthorizer = discountAuthorizer;
    } else if (!input.replay) {
      couponAuthorizer = await resolveAuthorizer(ctx, "pos:discount", grantFor("pos:discount"));
    } else if (input.authorizedByUserId) {
      const [authorizer] = await db.select({ id: users.id }).from(users)
        .where(and(eq(users.id, input.authorizedByUserId), eq(users.tenantId, ctx.tenantId))).limit(1);
      couponAuthorizer = authorizer?.id ?? null;
    } else if (ctx.permissions.includes("pos:discount")) {
      couponAuthorizer = ctx.cashierUserId;
    }
  }
  const couponUnauthorized = couponNeedsAuth && couponAuthorizer === null;

  // Validate tenders before touching the DB. A balance tender (store credit,
  // points) is only ever accepted through a loyalty claim — live, the claim
  // must be named; a replay is never refused and settles it below.
  const allowBalance = isReplay || Boolean(input.loyalty?.claimId);
  for (const p of input.payments) validateTender(p, { allowBalance });

  // The loyalty customer's phone (G13). Live, a number that is not a valid
  // mobile for the store's country refuses the sale like any bad input; on
  // replay it is dropped and flagged — the sale is a fact, the phone is not
  // worth halting the queue over.
  let loyaltyPhone: string | null = null;
  let loyaltyPhoneDropped = false;
  if (input.loyalty?.phone) {
    const tenant = await getTenantById(ctx.tenantId);
    const valid = walletKey(input.loyalty.phone) !== null
      && isValidCustomerPhone(input.loyalty.phone, (tenant?.country ?? "EG") as CountryCode);
    if (valid) loyaltyPhone = input.loyalty.phone;
    else if (isReplay) loyaltyPhoneDropped = true;
    else throw new PosSaleError("Invalid customer phone");
  }

  // Paid/change math is a pure function of the tenders — no dependency on the
  // placed order — so it can run before placeOrder. Whether that paid amount
  // is WITHIN the amount due needs placed.total, so that guard (and every
  // write it gates: tenders, adjustments, paymentStatus, audit chain, receipt)
  // runs inside onPlaced, on the order's own tx — a throw there rolls back the
  // order together with the sale, instead of leaving an orphan behind it.
  const paidAmount = round2(input.payments.reduce((s, p) => s + p.amount, 0));
  let changeAmount = 0;
  const tenderData = input.payments.map((p) => {
    const change = p.method === "cash" && p.tenderedAmount !== undefined
      ? Math.max(0, round2(p.tenderedAmount - p.amount))
      : 0;
    changeAmount = round2(changeAmount + change);
    return {
      tenantId: ctx.tenantId,
      method: p.method,
      amount: money(p.amount),
      tipAmount: money(p.tipAmount ?? 0),
      tenderedAmount: p.tenderedAmount !== undefined ? money(p.tenderedAmount) : null,
      changeAmount: p.method === "cash" ? money(change) : null,
      reference: p.reference ?? null,
      takenByUserId: ctx.cashierUserId,
      shiftId: shift?.id ?? null,
      clientPaymentId: p.clientPaymentId,
    };
  });
  const paymentStatusFor = (total: number): "paid" | "partially_paid" =>
    paidAmount >= total - 0.001 ? "paid" : "partially_paid";

  let committedReceipt: SaleReceipt | null = null;
  const placed = await placeOrder(ctx.tenantId, {
    branchId: ctx.branchId,
    fulfillmentType: "pickup",
    customerName: "Walk-in",
    customerPhone: loyaltyPhone ?? "000000000",
    notes: input.notes,
    lines: input.lines,
    channel: "pos",
    cashierUserId: ctx.cashierUserId,
    orderDiscountAmount: input.orderDiscountAmount,
    orderDiscountReason: input.orderDiscountReason,
    expectedTotal: input.expectedTotal,
    ...(input.couponCode ? { couponCode: input.couponCode } : {}),
    audit: { fingerprint: ctx.fingerprint, actorUserId: ctx.cashierUserId, actorType: "user" },
    replay: input.replay && {
      occurredAt: input.replay.occurredAt, lineSnapshots: input.replay.lineSnapshots,
      catalogVersion: input.replay.catalogVersion, appliedPromotions: input.replay.appliedPromotions,
      ...(input.replay.couponClaimId ? { couponClaim: { id: input.replay.couponClaimId, deviceId: ctx.deviceId } } : {}),
    },
    onPlaced: async (tx, placed) => {
      // Live: the register must never take more than the amount due. Replay:
      // the money already changed hands at the till, and the server's total
      // can differ purely because tenant pricing moved during the outage —
      // VAT, service charge and pricesIncludeVat are re-read live, so the
      // line snapshots cannot hold them. "Flag, never veto": the overage is
      // recorded on sale.recorded instead of failing the event and freezing
      // every queued sale behind it.
      const overpaidAtReplay = paidAmount > placed.total + 0.001 ? round2(paidAmount - placed.total) : 0;
      if (overpaidAtReplay > 0 && !isReplay) {
        throw new PosSaleError("Tenders exceed the amount due");
      }

      const tenderRows = tenderData.map((t) => ({ ...t, orderId: placed.orderId }));
      if (tenderRows.length > 0) await tx.insert(orderPayments).values(tenderRows);

      // Loyalty tenders (G13, spec §6): redeem the claim the online till took
      // (live: the tenders must equal it, or the sale is refused); a replay
      // with no usable claim is recorded and audited, never refused.
      const tenderedMinor = (m: string) => Math.round(input.payments.filter((p) => p.method === m).reduce((s, p) => s + p.amount, 0) * 100);
      await redeemSaleLoyaltyTx(tx, ctx, {
        orderId: placed.orderId, orderNumber: placed.orderNumber, phone: loyaltyPhone,
        claimId: input.loyalty?.claimId ?? null,
        creditTenderedMinor: tenderedMinor("store_credit"), pointsTenderedMinor: tenderedMinor("points"),
        saleTotalMinor: Math.round(placed.total * 100),
        replay: isReplay,
      });

      const events = [];
      input.lines.forEach((line, i) => {
        if ((line.discountAmount ?? 0) > 0) {
          events.push({
            tenantId: ctx.tenantId,
            orderId: placed.orderId,
            orderItemId: placed.itemIds[i],
            type: "line_discount" as const,
            amount: money(line.discountAmount!),
            reasonCode: line.discountReason ?? "other",
            byUserId: ctx.cashierUserId,
            authorizedByUserId: discountAuthorizer!,
          });
        }
      });
      if (hasOrderDiscount) {
        events.push({
          tenantId: ctx.tenantId,
          orderId: placed.orderId,
          orderItemId: null,
          type: "order_discount" as const,
          amount: money(input.orderDiscountAmount!),
          reasonCode: input.orderDiscountReason ?? "other",
          byUserId: ctx.cashierUserId,
          authorizedByUserId: discountAuthorizer!,
        });
      }
      if (events.length > 0) await tx.insert(posAdjustmentEvents).values(events);

      // No pending_verification case to preserve here (#187 review): recordSale
      // always places a NEW order with placeOrder's default cash method, which
      // starts `unpaid`, so a sale can never settle an offline-unverified order.
      // Tendering against an EXISTING order goes through addTender, which
      // refuses pending_verification outright.
      const paymentStatus = paymentStatusFor(placed.total);
      await tx.update(orders).set({ paymentStatus, updatedAt: new Date() }).where(eq(orders.id, placed.orderId));

      // Loyalty (G13): a till sale completes when it is recorded paid — the
      // goods leave the counter — so that is when it earns (spec §1). On
      // replay too: that is how an offline sale earns. The lot is dated by
      // the SERVER's receipt of the sale, never the till's `occurredAt` — a
      // till clock (or a payload) must not be able to backdate or extend
      // expiry (review #1).
      if (loyaltyPhone && paymentStatus === "paid") {
        await earnForOrderTx(tx, {
          tenantId: ctx.tenantId, branchId: ctx.branchId, actorUserId: ctx.cashierUserId, actorType: "user", fingerprint: ctx.fingerprint,
        }, {
          id: placed.orderId, orderNumber: placed.orderNumber, total: money(placed.total), deliveryFee: "0",
          customerId: null, customerPhone: loyaltyPhone,
        }, new Date());
      }

      // Emit the audit chain for this sale on the SAME tx. order.placed was already
      // appended by placeOrder above; discount.* rows come next, and sale.recorded
      // last so it is the tip. Forward emission points (void.line, void.order,
      // refund.*, inventory/PO/ETA events) attach to this same helper in
      // Specs 3/8/9/11 — no chain change.
      const auditCtx = { tenantId: ctx.tenantId, branchId: ctx.branchId, actorUserId: ctx.cashierUserId, fingerprint: ctx.fingerprint };
      for (let i = 0; i < input.lines.length; i++) {
        const line = input.lines[i];
        if ((line.discountAmount ?? 0) > 0) {
          await recordAuditEvent(auditCtx, {
            action: "discount.line_applied", entityType: "order", entityId: placed.orderId,
            summary: `Line discount ${money(line.discountAmount!)}`,
            metadata: {
              orderItemId: placed.itemIds[i], amount: money(line.discountAmount!), reasonCode: line.discountReason ?? "other",
              byUserId: ctx.cashierUserId, authorizedByUserId: discountAuthorizer,
              ...(discountAuthorizerDeactivated ? { authorizerDeactivated: true } : {}),
            },
            actorType: "user",
          }, tx);
        }
      }
      if (hasOrderDiscount) {
        await recordAuditEvent(auditCtx, {
          action: "discount.order_applied", entityType: "order", entityId: placed.orderId,
          summary: `Order discount ${money(input.orderDiscountAmount!)}`,
          metadata: {
            amount: money(input.orderDiscountAmount!), reasonCode: input.orderDiscountReason ?? "other",
            byUserId: ctx.cashierUserId, authorizedByUserId: discountAuthorizer,
            ...(discountAuthorizerDeactivated ? { authorizerDeactivated: true } : {}),
          },
          actorType: "user",
        }, tx);
      }
      if (couponUnauthorized) {
        await recordAuditEvent(auditCtx, {
          action: "promotion.coupon_unauthorized", entityType: "order", entityId: placed.orderId,
          summary: `Till sale #${placed.orderNumber} used coupon ${claimedCoupon?.code ?? ""} without a manager's authorisation`,
          metadata: { promotionId: claimedCoupon?.promotionId ?? null, code: claimedCoupon?.code ?? null, byUserId: ctx.cashierUserId },
          actorType: "user",
        }, tx);
      }
      await recordAuditEvent(auditCtx, {
        action: "sale.recorded", entityType: "order", entityId: placed.orderId,
        summary: `Sale #${placed.orderNumber} — ${paymentStatus}`,
        metadata: {
          orderNumber: String(placed.orderNumber), total: money(placed.total), paymentStatus,
          tenders: input.payments.map((p) => ({ method: p.method, amount: money(p.amount) })),
          ...(shiftClosedAtReplay ? { shiftClosedAtReplay: true } : {}),
          ...(shiftUnresolvedAtReplay ? { shiftUnresolvedAtReplay: true } : {}),
          ...(overpaidAtReplay > 0 ? { overpaidAtReplay: money(overpaidAtReplay) } : {}),
          ...(couponAuthorizer ? { couponAuthorizedByUserId: couponAuthorizer } : {}),
          ...(loyaltyPhoneDropped ? { loyaltyPhoneDropped: true } : {}),
        }, actorType: "user",
      }, tx);

      // No RLS on pos_order_receipts (by design — it's the idempotency lookup,
      // queried before a tenant tx exists), but the insert itself still runs
      // fine on this tenant tx: it commits with the sale instead of racing it.
      await tx.insert(posOrderReceipts).values({
        deviceId: ctx.deviceId,
        clientOrderId: input.clientOrderId,
        orderId: placed.orderId,
        orderNumber: String(placed.orderNumber),
      });

      // Built once, here, so the row sync-ingest reads back on a duplicate
      // ingest is byte-identical to what a fresh apply returns below — no
      // separate recomputation to drift out of sync with it.
      committedReceipt = {
        orderId: placed.orderId,
        orderNumber: String(placed.orderNumber),
        total: placed.total,
        paidAmount,
        changeAmount,
        paymentStatus,
        idempotent: false,
      };
      if (input.syncReceipt) {
        await tx.insert(posSyncEventReceipts).values({ ...input.syncReceipt, resultJson: committedReceipt });
      }
    },
  });

  // Fiscal (Spec 11): the sale is committed and returned regardless — the
  // sale is authoritative and must never be blocked or rolled back by fiscal
  // logic. This runs strictly AFTER placeOrder's own transaction has
  // committed (never from inside onPlaced, which is still mid-transaction),
  // so enqueueAndFinalizeReceipt opens its OWN withTenant here rather than
  // reusing one. `!existing` is always true on this path (an idempotent
  // replay returns early above, well before placeOrder is even called) —
  // kept explicit anyway so the guard reads as an invariant rather than an
  // assumption. EG tenants enqueue a pending e_receipt AND finalize it in
  // place — a local chain read, serialize and hash, no network — so the
  // printed customer copy carries its ETA uuid and QR at issuance, which the
  // post-clearance model requires; the worker submits it asynchronously and a
  // finalization that fails here is retried there (see
  // enqueueAndFinalizeReceipt). A non-EG tenant enqueues nothing (country
  // gate, F2) — no behavioural change. Caught and logged, never rethrown:
  // unlike the refund path below (whose enqueue runs INSIDE the refund's own
  // transaction for atomicity — see enqueueFiscalDocument's doc comment), a
  // fiscal failure here must not undo money already taken and a receipt
  // already printed.
  //
  // THE B2B BRANCH (round 2, Task 5) IS INSIDE THIS SAME try/catch, which is
  // the iron rule doing its job unchanged: a business buyer must not be able to
  // fail a sale the cashier has already taken money for. `input.buyer` is the
  // only thing that selects it, and its absence leaves every byte of the
  // consumer path exactly as it was — INSTEAD of an e_receipt, never as well as
  // one (see RecordSaleInput.buyer).
  const fiscalDocType = input.buyer ? "e_invoice" : "e_receipt";
  try {
    if (!existing && (await isFiscalEnabled(ctx.tenantId))) {
      if (input.buyer) {
        await enqueueAndFinalizeInvoice({ tenantId: ctx.tenantId }, placed.orderId, input.buyer);
      } else {
        await enqueueAndFinalizeReceipt({ tenantId: ctx.tenantId }, placed.orderId);
      }
    }
  } catch (err) {
    // Identifiers, not a bare message: this is the ONLY trace a failure here
    // leaves (no row, no audit event — see the plan's Task 5 Step 0
    // reconciliation-sweep note), so tenant/order must be readable straight
    // off the log line. Plain console.error, not notify(): notify writes to
    // the DB, which is exactly the failure mode already in play here, and an
    // awaited call inside this catch would itself risk the iron rule (the
    // sale must never be blocked by fiscal logic).
    // The docType is part of the identifiers, not decoration: a B2B sale and a
    // consumer sale fail here for different reasons and are fixed differently,
    // and this line is the only place that distinction is recorded.
    //
    // REDACTED, not the raw error: Drizzle puts a failed query's PARAMETERS in
    // `error.message`, and on the B2B branch those are the buyer's registration
    // number, name and address (`buyer_json`) — customer data that must not land
    // in the deployment's log stream. Same rule as the fiscal routes.
    console.error(
      `[fiscal] enqueue failed for tenant ${ctx.tenantId} order ${placed.orderId} docType ${fiscalDocType} (sale unaffected)`,
      redactedCause(err),
    );
  }

  // onPlaced always runs to completion before placeOrder resolves — see its
  // doc comment — so committedReceipt is set whenever we reach here.
  return committedReceipt!;
}

/**
 * The per-tender checks both recordSale and addTender run before any write.
 *
 * Every amount must be finite, not just positive: `!(amount > 0)` rejects NaN
 * but ADMITS Infinity (`Infinity > 0`), JSON's `1e999` parses to Infinity, and
 * tip/tendered had no check at all. Refused here as a PosSaleError (the
 * routes' 400) rather than left to money()'s floor, which would surface it as
 * a 500 three frames down.
 */
function validateTender(t: TenderInput, opts: { allowBalance?: boolean } = {}): void {
  // `store_credit` and `points` (G13) are balances: a till may only tender one
  // through a server claim (loyalty spec §6), never by naming the method.
  const methods: readonly string[] = opts.allowBalance ? ["cash", "card", "other", "store_credit", "points"] : ["cash", "card", "other"];
  if (!methods.includes(t.method)) {
    throw new PosSaleError("Unknown tender method");
  }
  if (!Number.isFinite(t.amount) || !(t.amount > 0)) {
    throw new PosSaleError("A tender must be a positive finite amount");
  }
  if (t.tipAmount !== undefined && !Number.isFinite(t.tipAmount)) {
    throw new PosSaleError("A tip must be a finite amount");
  }
  if (t.tenderedAmount !== undefined && !Number.isFinite(t.tenderedAmount)) {
    throw new PosSaleError("A tendered amount must be finite");
  }
  if (t.method !== "cash" && t.tenderedAmount !== undefined && t.tenderedAmount !== t.amount) {
    throw new PosSaleError("Only a cash tender can give change");
  }
}

/** Adds a tender to an existing (typically partially_paid) sale. Idempotent on clientPaymentId. */
export async function addTender(
  ctx: PosCashierContext,
  orderId: string,
  tender: TenderInput,
): Promise<SaleReceipt> {
  validateTender(tender);

  return withTenant(ctx.tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw new PosSaleError("Unknown order");
    // #165: an offline payment awaiting verification is settled in the
    // payments queue (payments:confirm), never at the till. Any tender here —
    // partial or full — would rewrite paymentStatus and disarm the fulfilment
    // gate without that authorization or its audit row (#187 review).
    if (order.paymentStatus === "pending_verification") throw new PaymentNeedsVerificationError();

    const existingTenders = await tx.select().from(orderPayments).where(eq(orderPayments.orderId, orderId));
    const already = existingTenders.find((t) => t.clientPaymentId === tender.clientPaymentId);

    const paidBefore = round2(existingTenders.reduce((s, t) => s + Number(t.amount), 0));
    const total = Number(order.total);

    if (!already) {
      if (paidBefore + tender.amount > total + 0.001) {
        throw new PosSaleError("Tender exceeds the amount due");
      }
      // Resolved on this tx so the stamp and the tender commit together. Only a
      // genuinely new tender needs a drawer — a retry of one already recorded
      // must stay idempotent even if that shift has since closed.
      const [shift] = await tx.select().from(posShifts)
        .where(and(eq(posShifts.deviceId, ctx.deviceId), eq(posShifts.status, "open")))
        .limit(1);
      if (tender.method === "cash" && !shift) throw new NoOpenShiftError();

      const change = tender.method === "cash" && tender.tenderedAmount !== undefined
        ? Math.max(0, round2(tender.tenderedAmount - tender.amount))
        : 0;
      await tx.insert(orderPayments).values({
        tenantId: ctx.tenantId,
        orderId,
        method: tender.method,
        amount: money(tender.amount),
        tipAmount: money(tender.tipAmount ?? 0),
        tenderedAmount: tender.tenderedAmount !== undefined ? money(tender.tenderedAmount) : null,
        changeAmount: tender.method === "cash" ? money(change) : null,
        reference: tender.reference ?? null,
        takenByUserId: ctx.cashierUserId,
        shiftId: shift?.id ?? null,
        clientPaymentId: tender.clientPaymentId,
      });
    }

    const after = await tx.select().from(orderPayments).where(eq(orderPayments.orderId, orderId));
    const paidAmount = round2(after.reduce((s, t) => s + Number(t.amount), 0));
    const paymentStatus: "paid" | "partially_paid" = paidAmount >= total - 0.001 ? "paid" : "partially_paid";

    await tx.update(orders).set({ paymentStatus, updatedAt: new Date() }).where(eq(orders.id, orderId));

    // Only a genuinely new tender advances the chain — a retried clientPaymentId
    // is idempotent and must not append a second audit row.
    if (!already) {
      await recordAuditEvent(
        { tenantId: ctx.tenantId, branchId: ctx.branchId, actorUserId: ctx.cashierUserId, fingerprint: ctx.fingerprint },
        { action: "payment.tender_added", entityType: "order", entityId: orderId,
          summary: `Tender ${tender.method} ${money(tender.amount)}`,
          metadata: { method: tender.method, amount: money(tender.amount), paymentStatus }, actorType: "user" },
        tx,
      );
    }

    return {
      orderId,
      orderNumber: String(order.orderNumber),
      total,
      paidAmount,
      changeAmount: round2(after.reduce((s, t) => s + Number(t.changeAmount ?? 0), 0)),
      paymentStatus,
      idempotent: Boolean(already),
    };
  });
}
