import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { orders } from "@/server/ordering/schema";
import { etaSubmissions, etaTenantConfig, type EtaSubmissionBuyer } from "./schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The gate for the whole fiscal subsystem (F1/F2): ETA e-invoicing /
 * e-receipts is an Egypt-specific obligation, so only a tenant whose
 * `country` is `"EG"` AND whose `eta_tenant_config.activation_status` is
 * `active` ever gets a fiscal submission enqueued (or a fiscal surface shown).
 * Every other tenant — any other country, or an EG tenant still part-way
 * through ETA onboarding (`not_configured` / `pending` / `suspended`) —
 * enqueues nothing and sees no behavioural change. The activation half is the
 * same test `resolveEtaConfig` applies before the worker submits anything, so
 * the enqueue side and the submit side can never disagree about a tenant.
 *
 * Evaluated PER SALE, at enqueue time — plain, uncached selects. Deliberately
 * not memoized: a cached/stale gate risks a tenant that changed country or
 * activation continuing to enqueue (or skip) on a value that no longer holds.
 *
 * NEVER call this inside another `withTenant` transaction: it takes its own
 * pool connection (see the pool-deadlock note in `issueRefund`).
 */
export async function isFiscalEnabled(tenantId: string): Promise<boolean> {
  const [t] = await db.select({ country: tenants.country }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (t?.country !== "EG") return false;
  return isEtaActivated(tenantId);
}

/**
 * The activation half of `isFiscalEnabled`, for a caller that already holds the
 * tenant row and has checked `country === "EG"` itself.
 */
export async function isEtaActivated(tenantId: string): Promise<boolean> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select({ activationStatus: etaTenantConfig.activationStatus })
      .from(etaTenantConfig)
      .where(eq(etaTenantConfig.tenantId, tenantId))
      .limit(1),
  );
  return row?.activationStatus === "active";
}

/**
 * A discriminated union, not an `{ orderId?, refundId? }` bag: the `docType`
 * decides which parent id is REQUIRED, so a caller cannot construct (or
 * TypeScript accept) an `e_receipt` carrying a `refundId`, or a
 * `return_receipt` carrying an `orderId` — the same split the
 * `eta_submissions_parent_xor` CHECK constraint enforces in the database.
 * The type system makes the mistake unrepresentable; the CHECK is the
 * backstop for anything that reaches the DB some other way.
 *
 * `e_invoice` SPLIT OUT OF THE ORDER-CARRYING ARM (round 2, Task 5) so it alone
 * can carry `buyerJson`. The buyer is the receiver block of an invoice and has
 * no meaning on any other document — an `e_receipt` names no buyer at all — so
 * the union is what refuses `{ docType: "e_receipt", buyerJson }` rather than a
 * runtime check that would have to exist for the same reason `parent_xor` does.
 */
export type EnqueueInput =
  | { docType: "e_receipt"; orderId: string }
  | { docType: "e_invoice"; orderId: string; buyerJson?: EtaSubmissionBuyer }
  | { docType: "return_receipt" | "credit_note"; refundId: string };

// `internalID` IS A MATCH KEY, NOT A LABEL. `finalize.ts` sets an invoice's
// `internalID` to `String(order.orderNumber)`, and ETA's Submit Documents
// response keys BOTH `acceptedDocuments` and `rejectedDocuments` on it — an
// invoice has no uuid of its own at submission, so this is the only value a 202
// can be matched back to its row on (`findByInternalId` in `./eta-provider`).
// Two live invoices sharing one value would silently cross-map ETA's assigned
// uuid/longId onto the wrong document.
//
// ASSERTED, as of round 2 Task 4, at the trigger that mints these rows:
// `config-service.requestB2bInvoice`'s JSDoc carries the per-TENANT proof
// (`orders.orderNumber` unique tenant-wide via `placeOrder`'s advisory-locked
// MAX+1, composed with the live pre-check that admits one non-rejected
// `e_invoice` per order) and the per-RIN caveat it cannot close: ETA scopes
// document identity per TAXPAYER, and two ServeOS tenants sharing one
// registration number are invisible to each other under RLS. If a tenant ever
// maps to more than one RIN — or an invoice is ever issued for something other
// than an order — the derivation has to change with it.

// The exact predicate text of the ORIGINAL-document partial unique indexes
// (`eta_submissions_order_original` / `eta_submissions_refund_original`,
// schema.ts) that enqueue idempotency must target. Postgres requires an
// `ON CONFLICT (...) WHERE <predicate>` arbiter's predicate to match a
// partial index's predicate to infer it as the conflict target — an
// `onConflictDoNothing` with the right columns but no (or a mismatched)
// `where` either targets the WRONG index (the non-partial-status one) or
// fails outright with "no unique or exclusion constraint matching the ON
// CONFLICT specification". Defined once, here, so the two can never drift
// apart from the schema that they mirror.
const ORDER_ORIGINAL_WHERE = sql`${etaSubmissions.orderId} is not null and ${etaSubmissions.referenceOldUuid} is null`;
const REFUND_ORIGINAL_WHERE = sql`${etaSubmissions.refundId} is not null and ${etaSubmissions.referenceOldUuid} is null`;

// The predicate text of the LIVE-document partial unique indexes
// (`eta_submissions_order` / `eta_submissions_refund`), which cap NON-REJECTED
// rows at one per (tenant, docType, order|refund). Same arbiter-inference rule
// as the pair above, different question: those cap the original document
// forever, these cap how many documents are in play RIGHT NOW.
//
// This is the pair a corrected resubmission targets. It carries
// `referenceOldUuid`, so it falls outside the ORIGINAL predicate entirely and
// nothing there would stop a second, third and fourth correction from
// coexisting; these indexes are what make "one live document per sale" true.
const ORDER_LIVE_WHERE = sql`${etaSubmissions.orderId} is not null and ${etaSubmissions.status} <> 'rejected'`;
const REFUND_LIVE_WHERE = sql`${etaSubmissions.refundId} is not null and ${etaSubmissions.status} <> 'rejected'`;

/**
 * A document for an order lists that order's lines, so it must not be queued
 * while an edit of the order is in flight (#227 review). The edit holds the
 * order row FOR UPDATE from its first read to its commit; this takes the row
 * FOR SHARE, so the two serialize either way round: the document waits for the
 * edit (and is then built from the edited lines), or the edit waits for the
 * document (and then refuses, `fiscal_issued`). The foreign key's own KEY SHARE
 * lock happened to give the same result, but only while the edit's lock mode
 * stays FOR UPDATE — this does not depend on it. Concurrent documents for one
 * order do not block each other.
 */
async function lockOrderForDocument(tx: Tx, orderId: string): Promise<void> {
  await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).for("share");
}

/**
 * Inserts a `pending` `eta_submissions` row. NO network call — a cheap,
 * durable local write; the async worker (Task 5) does the actual ETA I/O.
 *
 * Idempotent via `onConflictDoNothing` targeting the ORIGINAL-document
 * partial unique index (`eta_submissions_order_original` /
 * `_refund_original`), predicate included. That index ignores `status`, so a
 * duplicate enqueue for the same (tenant, docType, order|refund) is always a
 * no-op — even once the first row has been rejected. A deliberate corrected
 * resubmission after rejection is a NEW row that carries `referenceOldUuid`
 * (Task 5's job, via the worker/builder), which falls outside this
 * predicate and is admitted freely; this function never writes
 * `referenceOldUuid`, so it can only ever produce (or no-op against) an
 * original.
 *
 * Runs on the caller's transaction when one is passed, or opens its own
 * `withTenant` otherwise:
 *
 *   - Refund path (`tx` passed): the enqueue is part of the SAME transaction
 *     as the refund it accompanies. A failed insert here rolls the refund
 *     back WITH it — correct, because the refund has not yet been handed to
 *     a customer at that point, so refusing the whole operation is safe and
 *     keeps "a refund exists" and "its fiscal record was durably queued" from
 *     ever diverging.
 *
 *   - Sale path (`tx` omitted): called strictly AFTER `recordSale`'s own
 *     transaction has committed. The sale is authoritative and must never be
 *     blocked or rolled back by fiscal logic — so this opens an independent
 *     transaction, and the caller is expected to catch and log any failure
 *     rather than let it propagate (see `record-sale.ts`).
 *
 * `buyerJson` IS WRITTEN IN THE SAME INSERT (round 2, Task 5), and that is the
 * whole reason the parameter exists rather than the caller updating the row
 * afterwards. Task 4's trigger does enqueue-then-update because it owns a
 * transaction with an audit event in it — the update, the event and the insert
 * are one unit there, and it has a `tx` to make them so. The TILL has no such
 * transaction: `recordSale`'s has already committed by the time this runs (iron
 * rule), so an enqueue-then-update here would be two independent statements with
 * a window between them in which a `pending` `e_invoice` row exists carrying no
 * buyer. That row cannot be finalized (`finalizeInvoiceRow` throws a PERMANENT
 * `EtaConfigError("missing-buyer")`) and cannot be re-requested (the ladder in
 * `config-service.requestB2bInvoice` 409s a live invoice), so the sale would be
 * stuck undeclarable. One insert has no such window.
 *
 * The write is IDEMPOTENT-SAFE for free: `onConflictDoNothing` means a duplicate
 * enqueue never overwrites the buyer already staged on the winning row.
 */
export async function enqueueFiscalDocument(ctx: { tenantId: string }, input: EnqueueInput, tx?: Tx): Promise<void> {
  // `"orderId" in input` narrows the discriminated union by shape rather than
  // by comparing `docType` against two literals at a time. The narrowing works
  // here for the ordinary reason — the check sits INSIDE the closure, so it
  // applies to the branch it guards; `input` is a const parameter, so there is
  // no captured-variable subtlety to survive in the first place.
  const run = async (tx: Tx) => {
    if ("orderId" in input) {
      await lockOrderForDocument(tx, input.orderId);
      await tx.insert(etaSubmissions).values({
        tenantId: ctx.tenantId, docType: input.docType, orderId: input.orderId, refundId: null,
        status: "pending" as const, attempts: 0, requestJson: {},
        // Only the `e_invoice` arm carries one; `undefined` on the receipt arm
        // leaves the nullable column at its default, exactly as before.
        buyerJson: input.docType === "e_invoice" ? input.buyerJson : undefined,
      }).onConflictDoNothing({
        target: [etaSubmissions.tenantId, etaSubmissions.docType, etaSubmissions.orderId],
        where: ORDER_ORIGINAL_WHERE,
      });
      return;
    }
    await tx.insert(etaSubmissions).values({
      tenantId: ctx.tenantId, docType: input.docType, orderId: null, refundId: input.refundId,
      status: "pending" as const, attempts: 0, requestJson: {},
    }).onConflictDoNothing({
      target: [etaSubmissions.tenantId, etaSubmissions.docType, etaSubmissions.refundId],
      where: REFUND_ORIGINAL_WHERE,
    });
  };

  if (tx) {
    await run(tx);
    return;
  }
  await withTenant(ctx.tenantId, run);
}

/**
 * Queues a CORRECTED RESUBMISSION of a rejected document.
 *
 * ETA does not accept a fix in place. A corrected receipt is a NEW document
 * with a NEW self-computed uuid, still chained to its device's head, carrying
 * `referenceOldUUID` = the rejected document's uuid (addendum C3). So this
 * inserts a new row rather than touching the rejected one — which stays
 * exactly as ETA left it, under the same 5-year retention as every other
 * fiscal record. `./finalize` reads `referenceOldUuid` back off the new row
 * and puts it in the wire document, where it becomes part of the new uuid's
 * hash.
 *
 * PRECONDITIONS, both refused loudly rather than papered over:
 *   - the original must be `rejected` — a pending/submitted/accepted document
 *     is not superseded by anything, and correcting an ACCEPTED receipt is a
 *     return receipt, not a resubmission;
 *   - it must carry an `etaUuid` — that uuid IS the reference, and a rejected
 *     row without one never reached ETA at all, so re-enqueueing it as an
 *     original is the right move instead.
 *
 * IDEMPOTENT against the LIVE index pair: if a correction is already in play
 * for this sale (any non-rejected row), the insert no-ops and this returns
 * `null`. Two live corrections would be two documents ETA could both accept,
 * and the tenant would have declared one sale twice.
 *
 * NOT called automatically anywhere. Deciding that a rejection is understood
 * and the data now correct is a human judgement — the fiscal dashboard (Task
 * 6) owns the trigger. Auto-correcting on rejection would resubmit the same
 * bad data on a loop.
 *
 * THE BUYER TRAVELS WITH A CORRECTED INVOICE. An `e_invoice`'s receiver lives
 * in `buyer_json` (ServeOS stores it nowhere else), and the finalizer fails a
 * row without one permanently — so a correction that did not carry it would
 * swap one rejection for a `missing-buyer` failure. The original's buyer is
 * copied; `opts.buyerJson` replaces it when the correction IS the buyer (a
 * mistyped RIN being the commonest reason ETA refuses an invoice). Refused on
 * any other docType: a receipt has no buyer block at all.
 *
 * `outerTx` is optional, like `enqueueFiscalDocument`'s: the dashboard passes its
 * own so the who-asked-for-it audit event commits atomically with the row.
 *
 * @returns the new row's id, or `null` when a live document already exists.
 */
export async function enqueueCorrectedResubmission(
  ctx: { tenantId: string },
  originalSubmissionId: string,
  opts: { buyerJson?: EtaSubmissionBuyer } = {},
  outerTx?: Tx,
): Promise<string | null> {
  const run = async (tx: Tx): Promise<string | null> => {
    const [original] = await tx.select().from(etaSubmissions)
      .where(and(eq(etaSubmissions.tenantId, ctx.tenantId), eq(etaSubmissions.id, originalSubmissionId)))
      .limit(1);

    if (!original) {
      throw new Error(`fiscal: eta_submissions row ${originalSubmissionId} not found for tenant ${ctx.tenantId}`);
    }
    if (original.status !== "rejected") {
      throw new Error(
        `fiscal: submission ${originalSubmissionId} is ${original.status}, not rejected — ` +
          "only a document ETA refused can be superseded by a corrected resubmission",
      );
    }
    if (!original.etaUuid) {
      throw new Error(
        `fiscal: submission ${originalSubmissionId} was rejected without an etaUuid, so there is no document for a ` +
          "correction to reference — it never reached ETA and should be re-enqueued as an original instead",
      );
    }

    if (opts.buyerJson && original.docType !== "e_invoice") {
      throw new Error(
        `fiscal: submission ${originalSubmissionId} is ${original.docType} — only an e_invoice carries a buyer, so a ` +
          "corrected buyer cannot be attached to it",
      );
    }

    if (original.orderId) await lockOrderForDocument(tx, original.orderId);
    const values = {
      tenantId: ctx.tenantId,
      docType: original.docType,
      orderId: original.orderId,
      refundId: original.refundId,
      referenceOldUuid: original.etaUuid,
      status: "pending" as const,
      attempts: 0,
      requestJson: {},
      buyerJson: original.docType === "e_invoice" ? opts.buyerJson ?? original.buyerJson : null,
    };

    // Same shape-narrowing rule as `enqueueFiscalDocument`: which parent column
    // is set decides which live index arbitrates, and the CHECK constraint
    // guarantees exactly one of them is.
    const inserted = original.orderId
      ? await tx.insert(etaSubmissions).values(values).onConflictDoNothing({
          target: [etaSubmissions.tenantId, etaSubmissions.docType, etaSubmissions.orderId],
          where: ORDER_LIVE_WHERE,
        }).returning({ id: etaSubmissions.id })
      : await tx.insert(etaSubmissions).values(values).onConflictDoNothing({
          target: [etaSubmissions.tenantId, etaSubmissions.docType, etaSubmissions.refundId],
          where: REFUND_LIVE_WHERE,
        }).returning({ id: etaSubmissions.id });

    return inserted[0]?.id ?? null;
  };
  return outerTx ? run(outerTx) : withTenant(ctx.tenantId, run);
}
