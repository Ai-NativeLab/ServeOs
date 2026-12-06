import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { orders, orderItems, type Order, type OrderItem } from "@/server/ordering/schema";
import { orderPayments } from "@/server/pos/tender-schema";
import { posOrderReceipts } from "@/server/pos/schema";
import { refunds, refundLines, type Refund } from "@/server/pos/refund-schema";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { FiscalDocumentError, redactedErrorSummary } from "../errors";
import type { FiscalDocument } from "../provider";
import {
  zatcaEgsUnits, zatcaSubmissions, zatcaTenantConfig,
  type ZatcaEgsUnit, type ZatcaSubmission, type ZatcaTenantConfig,
} from "./schema";
import { ZatcaConfigError } from "./errors";
import { ZatcaStandardInvoiceNotEnabledError } from "./provider";
import {
  buildCreditNoteDocument, buildSimplifiedInvoiceDocument, ksaDateTime, toZatcaInvoiceData, type ZatcaMappingOptions,
} from "./map-order";
import { nextChainLink } from "./chain";
import { stampInvoice } from "./stamp";
import { QrEncodingError } from "./qr";
import { openSecret } from "./secrets";
import { assertArchiveConfigured } from "./config";
import { enqueueZatcaDocument } from "./zatca-enqueue";
import { settleZatcaProblem, unsignedGuard } from "./zatca-outcomes";
import type { ZatcaParty } from "./ubl";

/** Audit action for "a tax document was issued" — the moment it is signed and
 *  takes its place in the sequence, whether or not ZATCA has seen it yet. */
export const ZATCA_DOCUMENT_ISSUED = "zatca.document.issued";

/** A credit note whose invoice will never exist: nothing to reference (BR-KSA-56). */
export class ZatcaOriginalInvoiceNotIssuedError extends FiscalDocumentError {
  readonly code = "zatca-original-invoice-not-issued";
  constructor(readonly refundId: string, detail: string) {
    super(`fiscal: refund ${refundId} cannot be issued a credit note — ${detail}`);
    this.name = "ZatcaOriginalInvoiceNotIssuedError";
  }
}

export type ZatcaFinalizeOptions = {
  now?: () => Date;
  /** The document UUID source. Injectable so tests are deterministic. */
  uuid?: () => string;
};

export type ZatcaFinalizeOutcome =
  | { status: "finalized" | "already-finalized"; egsUnitId: string }
  | { status: "deferred"; reason: string };

type DocumentParts = {
  doc: FiscalDocument;
  order: Order;
  invoiceNumber: string;
  billingReference?: string;
  noteReason?: string;
};

/**
 * Signs one queued document: assigns its UUID, its counter and previous-invoice
 * hash, builds and stamps the XML, and advances the sequence — all in one
 * transaction.
 *
 * THIS IS WHERE A TAX INVOICE COMES INTO EXISTENCE. After it commits the
 * document has a place in the EGS unit's chain that can never be given back:
 * the counter is spent and the next document's previous-hash points here, even
 * if ZATCA later rejects this one (Technical Guidelines §7). Hence the order of
 * work inside:
 *
 *   1. Everything that can refuse the DOCUMENT runs first, before the sequence
 *      is touched — a sale that cannot be invoiced (bad data, unsupported
 *      charge) must not consume a counter.
 *   2. Only then is the unit row locked (`FOR UPDATE`), the head read, the
 *      document stamped, and the row and the new head written together. Two
 *      sales racing on one unit serialise on that lock; a failure after it
 *      rolls back the row and the head as one.
 *
 * Idempotent: a row that already carries a UUID is returned as
 * `already-finalized` and is never re-signed. The same bytes are what a retry
 * sends.
 *
 * No network. A simplified invoice is legally issued by signing it — reporting
 * happens later, within 24 hours (`./zatca-worker`).
 */
export async function finalizeZatcaSubmission(
  tenantId: string, submissionId: string, opts: ZatcaFinalizeOptions = {},
): Promise<ZatcaFinalizeOutcome> {
  const now = opts.now ?? (() => new Date());
  const uuid = opts.uuid ?? randomUUID;
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.select().from(zatcaSubmissions)
      .where(and(eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.id, submissionId)))
      .limit(1).for("update");
    if (!row) throw new Error(`fiscal: zatca_submissions row ${submissionId} not found for tenant ${tenantId}`);
    if (row.uuid && row.egsUnitId) return { status: "already-finalized", egsUnitId: row.egsUnitId } as const;
    if (row.kind === "standard_invoice" || row.kind === "standard_credit_note") {
      throw new ZatcaStandardInvoiceNotEnabledError();
    }

    const config = await loadTenantConfig(tx, tenantId);
    // The production gate, BEFORE anything is signed: a production invoice must
    // never be issued — and handed to a customer — when it could not then be
    // reported and archived. Refused here, the row waits unsigned.
    assertArchiveConfigured(config.environment);
    const mapping = { deliveryFeeVat: config.deliveryFeeVat };
    const parts = row.kind === "simplified_invoice"
      ? await saleParts(tx, tenantId, row, mapping)
      : await creditNoteParts(tx, tenantId, row, mapping);
    if ("deferred" in parts) return { status: "deferred", reason: parts.deferred } as const;

    // --- from here on the sequence is held ---
    const unit = await lockUnit(tx, tenantId, await resolveUnitId(tx, tenantId, parts.order, config));
    const link = nextChainLink({ lastIcv: unit.lastIcv, lastInvoiceHash: unit.lastInvoiceHash });
    // THE ISSUE INSTANT. It is the invoice's IssueDate/IssueTime, the stamp's
    // signing time, `issued_at`, and what the 24-hour reporting window counts
    // from — one moment, read once. Not `orders.placed_at`: an order paid a day
    // after it was placed is invoiced when it is paid.
    const issuedAt = now();
    const signedAt = ksaDateTime(issuedAt);
    const data = toZatcaInvoiceData(parts.doc, {
      profile: "simplified",
      documentType: row.kind === "simplified_invoice" ? "invoice" : "credit_note",
      invoiceNumber: parts.invoiceNumber,
      uuid: uuid(),
      icv: link.icv,
      previousInvoiceHash: link.previousInvoiceHash,
      issuedAt,
      seller: sellerParty(config),
      ...(parts.billingReference ? { billingReference: parts.billingReference } : {}),
      ...(parts.noteReason ? { noteReason: parts.noteReason } : {}),
    });
    const stamped = stamp(data, unit, tenantId, `${signedAt.date}T${signedAt.time}`);

    // Head first, then the document — and both inside this transaction. If the
    // second write fails (or anything after it), the head moves back with it:
    // a counter is spent only by a document that exists.
    await tx.update(zatcaEgsUnits)
      .set({ lastIcv: link.icv, lastInvoiceHash: stamped.invoiceHash, updatedAt: issuedAt })
      .where(and(eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.id, unit.id)));
    await tx.update(zatcaSubmissions).set({
      egsUnitId: unit.id,
      invoiceNumber: data.invoiceNumber,
      uuid: data.uuid,
      icv: link.icv,
      previousInvoiceHash: link.previousInvoiceHash,
      invoiceHash: stamped.invoiceHash,
      signedXml: stamped.xml,
      qrPayload: stamped.qr,
      issuedAt,
      problemCode: null,
      lastError: null,
    }).where(and(eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.id, row.id), isNull(zatcaSubmissions.uuid)));

    await recordAuditEvent({ tenantId, actorUserId: null, fingerprint: emptyFingerprint() }, {
      action: ZATCA_DOCUMENT_ISSUED,
      entityType: "zatca_submission",
      entityId: row.id,
      summary: `ZATCA ${row.kind.replace(/_/g, " ")} ${data.invoiceNumber} issued (counter ${link.icv})`,
      metadata: {
        kind: row.kind, invoiceNumber: data.invoiceNumber, uuid: data.uuid, icv: link.icv,
        egsUnitId: unit.id, invoiceHash: stamped.invoiceHash,
      },
      actorType: "system",
    }, tx);
    return { status: "finalized", egsUnitId: unit.id } as const;
  });
}

function stamp(data: Parameters<typeof stampInvoice>[0], unit: ZatcaEgsUnit, tenantId: string, signingTime: string) {
  if (unit.status !== "active") {
    throw new ZatcaConfigError(
      "zatca-unit-not-active",
      `fiscal: EGS unit "${unit.name}" is ${unit.status}, not active — it cannot sign tax invoices. Finish or renew its ZATCA onboarding.`,
    );
  }
  if (unit.signingLocation !== "server") {
    throw new ZatcaConfigError(
      "zatca-unit-signs-on-device",
      `fiscal: EGS unit "${unit.name}" signs on its own device; the server holds no key for it and cannot issue documents in its sequence`,
    );
  }
  if (!unit.productionCertificate || !unit.privateKeyRef) {
    throw new ZatcaConfigError(
      "zatca-unit-incomplete",
      `fiscal: EGS unit "${unit.name}" is marked active but holds no certificate or signing key — onboard it again`,
    );
  }
  try {
    return stampInvoice(data, {
      privateKeyPem: openSecret(unit.privateKeyRef, { tenantId, egsUnitId: unit.id, column: "private_key_ref" }),
      // `binarySecurityToken` is the base64 certificate, base64-encoded once more.
      certificate: Buffer.from(unit.productionCertificate, "base64").toString("utf8"),
      signingTime,
    });
  } catch (err) {
    if (err instanceof QrEncodingError) {
      throw new ZatcaConfigError(
        "zatca-qr-too-long",
        `fiscal: the invoice QR cannot be encoded (${err.message}) — shorten the registered seller name`,
      );
    }
    throw err;
  }
}

async function loadTenantConfig(tx: Tx, tenantId: string): Promise<ZatcaTenantConfig> {
  const [config] = await tx.select().from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1);
  if (!config) {
    throw new ZatcaConfigError("zatca-not-configured", `fiscal: tenant ${tenantId} has no ZATCA tax registration on file`);
  }
  return config;
}

function sellerParty(config: ZatcaTenantConfig): ZatcaParty {
  return {
    otherId: { scheme: config.sellerIdScheme, value: config.sellerId },
    address: { ...config.addressJson, countryCode: "SA" },
    vatNumber: config.vatNumber,
    name: config.sellerNameAr,
  };
}

/** The till's own sequence, else the branch's, else the tenant default. A
 *  till- or branch-scoped unit is used only while it is ACTIVE: a retired or
 *  not-yet-onboarded one falls through to the next, so its sales are signed by
 *  a unit that can sign rather than left waiting on one that cannot. */
async function resolveUnitId(tx: Tx, tenantId: string, order: Order, config: ZatcaTenantConfig): Promise<string> {
  const [receipt] = await tx.select({ deviceId: posOrderReceipts.deviceId })
    .from(posOrderReceipts).where(eq(posOrderReceipts.orderId, order.id)).limit(1);
  if (receipt) {
    const [deviceUnit] = await tx.select({ id: zatcaEgsUnits.id }).from(zatcaEgsUnits)
      .where(and(
        eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.posDeviceId, receipt.deviceId), eq(zatcaEgsUnits.status, "active"),
      )).limit(1);
    if (deviceUnit) return deviceUnit.id;
  }
  const [branchUnit] = await tx.select({ id: zatcaEgsUnits.id }).from(zatcaEgsUnits)
    .where(and(
      eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.branchId, order.branchId), isNull(zatcaEgsUnits.posDeviceId),
      eq(zatcaEgsUnits.status, "active"),
    )).limit(1);
  if (branchUnit) return branchUnit.id;
  if (config.defaultEgsUnitId) return config.defaultEgsUnitId;
  throw new ZatcaConfigError(
    "zatca-no-unit",
    "fiscal: no EGS unit is set up to issue this tenant's invoices — onboard one with ZATCA and make it the default",
  );
}

async function lockUnit(tx: Tx, tenantId: string, unitId: string): Promise<ZatcaEgsUnit> {
  const [unit] = await tx.select().from(zatcaEgsUnits)
    .where(and(eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.id, unitId))).limit(1).for("update");
  if (!unit) throw new ZatcaConfigError("zatca-no-unit", `fiscal: EGS unit ${unitId} does not exist`);
  return unit;
}

async function loadOrder(tx: Tx, tenantId: string, orderId: string): Promise<{ order: Order; items: OrderItem[] }> {
  const [order] = await tx.select().from(orders).where(and(eq(orders.tenantId, tenantId), eq(orders.id, orderId))).limit(1);
  if (!order) throw new Error(`fiscal: order ${orderId} not found for tenant ${tenantId}`);
  const items = await tx.select().from(orderItems)
    .where(and(eq(orderItems.tenantId, tenantId), eq(orderItems.orderId, orderId))).orderBy(asc(orderItems.id));
  return { order, items };
}

/** How many documents were already issued for this sale/refund — a corrected
 *  document's number is the original's with `-C<n>`, so no two share a number. */
async function correctionSuffix(tx: Tx, tenantId: string, row: ZatcaSubmission): Promise<string> {
  if (!row.supersedesId) return "";
  const parent = row.orderId ? eq(zatcaSubmissions.orderId, row.orderId) : eq(zatcaSubmissions.refundId, row.refundId!);
  const earlier = await tx.select({ id: zatcaSubmissions.id }).from(zatcaSubmissions)
    .where(and(
      eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.kind, row.kind), parent,
      sql`${zatcaSubmissions.uuid} is not null`,
    ));
  return `-C${earlier.length}`;
}

async function saleParts(
  tx: Tx, tenantId: string, row: ZatcaSubmission, mapping: ZatcaMappingOptions,
): Promise<DocumentParts> {
  const { order, items } = await loadOrder(tx, tenantId, row.orderId!);
  const payments = await tx.select().from(orderPayments)
    .where(and(eq(orderPayments.tenantId, tenantId), eq(orderPayments.orderId, order.id)));
  const doc = buildSimplifiedInvoiceDocument(
    { order, items, taxCodes: [], payments, previousUuid: "", deviceSerial: null }, mapping,
  );
  return { doc, order, invoiceNumber: `${order.orderNumber}${await correctionSuffix(tx, tenantId, row)}` };
}

async function creditNoteParts(
  tx: Tx, tenantId: string, row: ZatcaSubmission, mapping: ZatcaMappingOptions,
): Promise<DocumentParts | { deferred: string }> {
  const [refund] = await tx.select().from(refunds)
    .where(and(eq(refunds.tenantId, tenantId), eq(refunds.id, row.refundId!))).limit(1);
  if (!refund) throw new Error(`fiscal: refund ${row.refundId} not found for ZATCA submission ${row.id}`);
  const { order, items } = await loadOrder(tx, tenantId, refund.orderId);

  // The invoice being credited (BR-KSA-56). It must exist and be signed — its
  // number is what the note references. It need NOT have been reported yet:
  // documents may reach ZATCA in any order (Technical Guidelines §7).
  const originals = await tx.select({
    invoiceNumber: zatcaSubmissions.invoiceNumber, status: zatcaSubmissions.status, uuid: zatcaSubmissions.uuid,
  }).from(zatcaSubmissions)
    .where(and(
      eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.kind, "simplified_invoice"),
      eq(zatcaSubmissions.orderId, order.id),
    ))
    .orderBy(desc(zatcaSubmissions.createdAt));
  const original = originals.find((candidate) => candidate.uuid && candidate.status !== "rejected")
    ?? originals.find((candidate) => candidate.uuid);
  if (!original?.invoiceNumber) {
    // Not issued. Either it still may be (queued, or waiting on setup) — then
    // this note waits, for a bounded time (the worker caps deferrals) — or it
    // never will be, and waiting would be forever.
    if (originals.some((candidate) => candidate.status === "pending")) {
      return { deferred: "the invoice this credit note references is not issued yet" };
    }
    throw new ZatcaOriginalInvoiceNotIssuedError(
      refund.id,
      originals.length === 0
        ? "the sale it refunds has no ZATCA invoice, so there is nothing for a credit note to reference"
        : "the tax invoice for the sale it refunds could not be issued",
    );
  }

  const lines = await tx.select().from(refundLines)
    .where(and(eq(refundLines.tenantId, tenantId), eq(refundLines.refundId, refund.id)));
  const doc = buildCreditNoteDocument({
    parentUuid: original.uuid!, refund, lines, items, order, taxCodes: [], previousUuid: "", deviceSerial: null,
  }, mapping);
  return {
    doc, order,
    invoiceNumber: `${order.orderNumber}-R${await refundOrdinal(tx, tenantId, refund)}${await correctionSuffix(tx, tenantId, row)}`,
    billingReference: original.invoiceNumber,
    noteReason: refund.reasonText?.trim() || refund.reasonCode.replace(/_/g, " "),
  };
}

async function refundOrdinal(tx: Tx, tenantId: string, refund: Refund): Promise<number> {
  const siblings = await tx.select({ id: refunds.id }).from(refunds)
    .where(and(eq(refunds.tenantId, tenantId), eq(refunds.orderId, refund.orderId)))
    .orderBy(asc(refunds.createdAt), asc(refunds.id));
  return siblings.findIndex((sibling) => sibling.id === refund.id) + 1;
}

/**
 * Queues AND signs the simplified invoice for a sale, so the receipt handed to
 * the customer carries its QR.
 *
 * Runs AFTER the sale's transaction has committed and never throws for a
 * signing failure: the sale stands regardless, the row stays queued, and the
 * worker retries or fails it visibly. Only a failure to QUEUE propagates (to
 * the caller's own catch — see `recordSale`).
 */
export async function enqueueAndFinalizeSimplifiedInvoice(
  ctx: { tenantId: string }, orderId: string, opts: { now?: () => Date } = {},
): Promise<void> {
  const now = opts.now ?? (() => new Date());
  await enqueueZatcaDocument(ctx, { kind: "simplified_invoice", orderId });
  const [row] = await withTenant(ctx.tenantId, (tx) =>
    tx.select({
      id: zatcaSubmissions.id, kind: zatcaSubmissions.kind, attempts: zatcaSubmissions.attempts,
      deferrals: zatcaSubmissions.deferrals,
    }).from(zatcaSubmissions).where(and(
      eq(zatcaSubmissions.tenantId, ctx.tenantId),
      eq(zatcaSubmissions.kind, "simplified_invoice"),
      eq(zatcaSubmissions.orderId, orderId),
      isNull(zatcaSubmissions.supersedesId),
    )).limit(1));
  if (!row) return;
  try {
    await finalizeZatcaSubmission(ctx.tenantId, row.id, { now });
  } catch (err) {
    // The sale stands. But the till is about to print a receipt, and it must be
    // able to SAY that the tax invoice is pending or could not be issued — so
    // the reason is recorded on the row now, by the same rules the worker
    // applies, rather than left for the next drain to discover.
    console.error(
      `[fiscal] ZATCA finalize-at-sale failed for tenant ${ctx.tenantId} order ${orderId} (row kept; see its problem_code): ${redactedErrorSummary(err)}`,
    );
    try {
      await settleZatcaProblem(ctx.tenantId, row, err, now, unsignedGuard(ctx.tenantId, row.id));
    } catch (settleErr) {
      console.error(`[fiscal] could not record the ZATCA problem for order ${orderId}: ${redactedErrorSummary(settleErr)}`);
    }
  }
}

const RECONCILE_AFTER_MS = 5 * 60 * 1000;
const RECONCILE_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Issues the invoice for any paid sale that has none — the only route by which
 * a web or WhatsApp order gets one (nothing in `placeOrder` enqueues), and the
 * safety net for a till sale whose post-commit enqueue was lost.
 *
 * Bounded below by the tenant's activation time: a sale placed before the
 * tenant was onboarded is not retroactively invoiced.
 */
export async function reconcileMissingZatcaInvoices(
  ctx: { tenantId: string }, opts: { limit?: number; olderThanMs?: number; now?: () => Date } = {},
): Promise<{ enqueued: number }> {
  const now = opts.now ?? (() => new Date());
  const cutoff = new Date(now().getTime() - (opts.olderThanMs ?? RECONCILE_AFTER_MS));
  const horizon = new Date(now().getTime() - RECONCILE_HORIZON_MS);
  const stale = await withTenant(ctx.tenantId, async (tx) => {
    const [config] = await tx.select({ activatedAt: zatcaTenantConfig.activatedAt })
      .from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, ctx.tenantId)).limit(1);
    if (!config?.activatedAt) return [];
    const floor = config.activatedAt > horizon ? config.activatedAt : horizon;
    return tx.select({ id: orders.id }).from(orders)
      .where(and(
        eq(orders.tenantId, ctx.tenantId),
        lt(orders.placedAt, cutoff),
        gt(orders.placedAt, floor),
        sql`${orders.status} not in ('cancelled','rejected')`,
        sql`${orders.paymentStatus} not in ('unpaid','pending_verification')`,
        sql`not exists (select 1 from ${zatcaSubmissions} where ${zatcaSubmissions.orderId} = ${orders.id})`,
      ))
      .orderBy(asc(orders.placedAt))
      .limit(opts.limit ?? 50);
  });
  let enqueued = 0;
  for (const order of stale) {
    try {
      await enqueueAndFinalizeSimplifiedInvoice(ctx, order.id, { now });
      enqueued++;
    } catch (err) {
      console.error(`[fiscal] ZATCA reconciliation enqueue failed for tenant ${ctx.tenantId} order ${order.id}: ${redactedErrorSummary(err)}`);
    }
  }
  return { enqueued };
}
