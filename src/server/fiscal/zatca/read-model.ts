import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { refunds } from "@/server/pos/refund-schema";
import {
  zatcaSubmissions, zatcaTenantConfig,
  type ZatcaDocumentKind, type ZatcaSellerAddress, type ZatcaSubmissionStatus,
} from "./schema";
import { ownerMessage } from "./alerts";

/**
 * READ-ONLY views of ZATCA state. Two audiences, two shapes, never mixed:
 *
 *   `getZatcaSaleInvoice`  what a RECEIPT or the customer's ORDER PAGE may show.
 *                          The seller block, the invoice number, the QR and one
 *                          of three states. No cause, no error text, no ZATCA
 *                          response — a customer is told that their tax invoice
 *                          is pending or could not be issued, not why.
 *   `listZatcaAttention`   what the OWNER sees: which orders need something,
 *                          and the cause in owner language.
 *
 * Nothing here selects a key, a secret reference or signed XML.
 */

export type ZatcaInvoiceState =
  /** Signed: a tax invoice exists and its QR can be printed. */
  | "issued"
  /** Queued or waiting on setup: it will be issued without anyone acting on this order. */
  | "pending"
  /** It could not be issued; the owner has been told. */
  | "not_issued";

export type ZatcaSeller = { nameAr: string; nameEn: string | null; vatNumber: string; address: ZatcaSellerAddress };

export type ZatcaSaleInvoice = {
  state: ZatcaInvoiceState;
  invoiceNumber: string | null;
  /** base64 TLV — encode THIS STRING as the QR image. */
  qrPayload: string | null;
  issuedAt: Date | null;
  seller: ZatcaSeller;
};

/**
 * The tax-invoice block for one sale, or `null` when the tenant does not issue
 * ZATCA invoices (not Saudi-registered with ServeOS, or not yet active) — in
 * which case a surface shows nothing at all, exactly as before.
 *
 * A sale with no row yet (a web order the sweep has not reached) is `pending`:
 * its invoice will be issued without anyone doing anything.
 */
export async function getZatcaSaleInvoice(tenantId: string, orderId: string): Promise<ZatcaSaleInvoice | null> {
  return withTenant(tenantId, async (tx) => {
    const [config] = await tx.select({
      activationStatus: zatcaTenantConfig.activationStatus,
      nameAr: zatcaTenantConfig.sellerNameAr, nameEn: zatcaTenantConfig.sellerNameEn,
      vatNumber: zatcaTenantConfig.vatNumber, address: zatcaTenantConfig.addressJson,
    }).from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1);
    if (!config || config.activationStatus !== "active") return null;
    const seller: ZatcaSeller = { nameAr: config.nameAr, nameEn: config.nameEn, vatNumber: config.vatNumber, address: config.address };

    // The live document for the sale: a correction supersedes the rejected one.
    const rows = await tx.select({
      status: zatcaSubmissions.status, uuid: zatcaSubmissions.uuid, invoiceNumber: zatcaSubmissions.invoiceNumber,
      qrPayload: zatcaSubmissions.qrPayload, issuedAt: zatcaSubmissions.issuedAt,
    }).from(zatcaSubmissions)
      .where(and(
        eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.orderId, orderId),
        sql`${zatcaSubmissions.kind} in ('simplified_invoice','standard_invoice')`,
      ))
      .orderBy(desc(zatcaSubmissions.createdAt));
    const issued = rows.find((row) => row.uuid && row.status !== "rejected") ?? rows.find((row) => row.uuid);
    if (issued) {
      return { state: "issued", invoiceNumber: issued.invoiceNumber, qrPayload: issued.qrPayload, issuedAt: issued.issuedAt, seller };
    }
    const state: ZatcaInvoiceState = rows.length > 0 && rows.every((row) => row.status === "failed") ? "not_issued" : "pending";
    return { state, invoiceNumber: null, qrPayload: null, issuedAt: null, seller };
  });
}

export type ZatcaAttentionEntry = {
  submissionId: string;
  kind: ZatcaDocumentKind;
  orderId: string;
  orderNumber: number;
  status: ZatcaSubmissionStatus;
  /** Whether the document is signed (it has a number and a QR) — a signed row
   *  that needs attention is one that could not be SENT. */
  issued: boolean;
  invoiceNumber: string | null;
  problemCode: string | null;
  /** The cause, in the owner's terms. */
  ownerMessage: string;
  /** Technical detail for support; may name deployment settings. */
  lastError: string | null;
  createdAt: Date;
};

/**
 * Documents the owner should know about: those that could not be issued, those
 * ZATCA rejected and nothing has yet replaced, and those waiting on a problem.
 * A document that is merely queued, or in a normal transport retry, is not here.
 */
export async function listZatcaAttention(tenantId: string, opts: { limit?: number } = {}): Promise<ZatcaAttentionEntry[]> {
  const rows = await withTenant(tenantId, (tx) => tx.select({
    submissionId: zatcaSubmissions.id, kind: zatcaSubmissions.kind, status: zatcaSubmissions.status,
    uuid: zatcaSubmissions.uuid, invoiceNumber: zatcaSubmissions.invoiceNumber,
    problemCode: zatcaSubmissions.problemCode, lastError: zatcaSubmissions.lastError, createdAt: zatcaSubmissions.createdAt,
    orderId: sql<string>`coalesce(${zatcaSubmissions.orderId}, ${refunds.orderId})`,
    orderNumber: orders.orderNumber,
  }).from(zatcaSubmissions)
    .leftJoin(refunds, eq(refunds.id, zatcaSubmissions.refundId))
    .innerJoin(orders, sql`${orders.id} = coalesce(${zatcaSubmissions.orderId}, ${refunds.orderId})`)
    .where(and(
      eq(zatcaSubmissions.tenantId, tenantId),
      sql`(
        ${zatcaSubmissions.status} = 'failed'
        or (${zatcaSubmissions.status} = 'pending' and ${zatcaSubmissions.problemCode} is not null
            and ${zatcaSubmissions.problemCode} <> 'zatca-transport')
        or (${zatcaSubmissions.status} = 'rejected' and not exists (
              select 1 from zatca_submissions newer where newer.supersedes_id = ${zatcaSubmissions.id}))
      )`,
    ))
    .orderBy(desc(zatcaSubmissions.createdAt))
    .limit(opts.limit ?? 100));
  return rows.map((row) => ({
    submissionId: row.submissionId, kind: row.kind, orderId: row.orderId, orderNumber: row.orderNumber,
    status: row.status, issued: row.uuid !== null, invoiceNumber: row.invoiceNumber, problemCode: row.problemCode,
    ownerMessage: ownerMessage(row.problemCode ?? "").body, lastError: row.lastError, createdAt: row.createdAt,
  }));
}

export type ZatcaSubmissionView = {
  id: string;
  kind: ZatcaDocumentKind;
  status: ZatcaSubmissionStatus;
  orderId: string;
  orderNumber: number;
  invoiceNumber: string | null;
  icv: number | null;
  hasWarnings: boolean;
  /** Signed: it has a number, a counter and a QR. */
  issued: boolean;
  issuedAt: Date | null;
  acceptedAt: Date | null;
  createdAt: Date;
  attempts: number;
  problemCode: string | null;
  /** The cause in the owner's terms; null when there is nothing to say. */
  ownerMessage: string | null;
  /** Technical detail / ZATCA's own messages. */
  lastError: string | null;
  /** ZATCA's warning and error messages from its last answer, as "CODE: text". */
  zatcaMessages: string[];
  /** Issued more than 20 hours ago and still not accepted by ZATCA. */
  lateRisk: boolean;
  /** What the owner can do: re-queue (failed / waiting) or issue a corrected document (rejected). */
  action: "requeue" | "correct" | null;
};

const LATE_RISK_MS = 20 * 60 * 60 * 1000;

function messagesOf(response: Record<string, unknown> | null): string[] {
  const validation = (response?.validationResults ?? null) as Record<string, unknown> | null;
  const lists = [validation?.errorMessages, validation?.warningMessages, response?.errors];
  return lists.flatMap((list) => (Array.isArray(list) ? list : [])).slice(0, 10).map((entry) => {
    const { code, message } = (entry ?? {}) as Record<string, unknown>;
    return [code, message].filter((part) => typeof part === "string").join(": ");
  }).filter(Boolean);
}

/**
 * The owner's submissions table, newest first, optionally one status only.
 */
export async function listZatcaSubmissions(
  tenantId: string, opts: { limit?: number; status?: ZatcaSubmissionStatus; now?: Date } = {},
): Promise<ZatcaSubmissionView[]> {
  const now = opts.now ?? new Date();
  const rows = await withTenant(tenantId, (tx) => tx.select({
    id: zatcaSubmissions.id, kind: zatcaSubmissions.kind, status: zatcaSubmissions.status,
    uuid: zatcaSubmissions.uuid, invoiceNumber: zatcaSubmissions.invoiceNumber, icv: zatcaSubmissions.icv,
    hasWarnings: zatcaSubmissions.hasWarnings, issuedAt: zatcaSubmissions.issuedAt, acceptedAt: zatcaSubmissions.acceptedAt,
    createdAt: zatcaSubmissions.createdAt, attempts: zatcaSubmissions.attempts, problemCode: zatcaSubmissions.problemCode,
    lastError: zatcaSubmissions.lastError, responseJson: zatcaSubmissions.responseJson,
    superseded: sql<boolean>`exists (select 1 from zatca_submissions newer where newer.supersedes_id = ${zatcaSubmissions.id})`,
    orderId: sql<string>`coalesce(${zatcaSubmissions.orderId}, ${refunds.orderId})`,
    orderNumber: orders.orderNumber,
  }).from(zatcaSubmissions)
    .leftJoin(refunds, eq(refunds.id, zatcaSubmissions.refundId))
    .innerJoin(orders, sql`${orders.id} = coalesce(${zatcaSubmissions.orderId}, ${refunds.orderId})`)
    .where(and(eq(zatcaSubmissions.tenantId, tenantId), opts.status ? eq(zatcaSubmissions.status, opts.status) : undefined))
    .orderBy(desc(zatcaSubmissions.createdAt))
    .limit(opts.limit ?? 50));
  return rows.map((row) => {
    const waiting = row.status === "pending" && row.problemCode !== null && row.problemCode !== "zatca-transport";
    return {
      id: row.id, kind: row.kind, status: row.status, orderId: row.orderId, orderNumber: row.orderNumber,
      invoiceNumber: row.invoiceNumber, icv: row.icv, hasWarnings: row.hasWarnings, issued: row.uuid !== null,
      issuedAt: row.issuedAt, acceptedAt: row.acceptedAt, createdAt: row.createdAt, attempts: row.attempts,
      problemCode: row.problemCode,
      ownerMessage: row.problemCode && row.status !== "reported" && row.status !== "cleared" ? ownerMessage(row.problemCode).body : null,
      lastError: row.lastError,
      zatcaMessages: messagesOf(row.responseJson),
      lateRisk: row.status === "pending" && row.issuedAt !== null && now.getTime() - row.issuedAt.getTime() > LATE_RISK_MS,
      action: row.status === "failed" || waiting ? "requeue" : row.status === "rejected" && !row.superseded ? "correct" : null,
    };
  });
}

/** Number of documents signed but not yet accepted by ZATCA, and the age of the
 *  oldest — the dashboard's 24-hour-window gauge. */
export async function zatcaUnreportedSummary(tenantId: string): Promise<{ count: number; oldestIssuedAt: Date | null }> {
  const [row] = await withTenant(tenantId, (tx) => tx.select({
    count: sql<number>`count(*)::int`,
    oldestIssuedAt: sql<Date | null>`min(${zatcaSubmissions.issuedAt})`.mapWith(zatcaSubmissions.issuedAt),
  }).from(zatcaSubmissions).where(and(
    eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.status, "pending"),
    sql`${zatcaSubmissions.uuid} is not null`, isNull(zatcaSubmissions.acceptedAt),
  )));
  return { count: row?.count ?? 0, oldestIssuedAt: row?.oldestIssuedAt ?? null };
}
