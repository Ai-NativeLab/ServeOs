import QRCode from "qrcode";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { refunds } from "@/server/pos/refund-schema";
import {
  zatcaEgsUnits, zatcaSubmissions, zatcaTenantConfig,
  type ZatcaDocumentKind, type ZatcaSellerAddress, type ZatcaSubmissionStatus,
} from "./schema";
import { alertCause, ownerMessage } from "./alerts";
import { productionGateOpen } from "./config";
import { UNEXPECTED_SURFACE_AFTER } from "./zatca-outcomes";
import { decodeQr } from "./qr";
import { subtractDecimal } from "../decimal";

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
  /** What the customer paid (`orders.total`) — the invoice's amount payable. */
  payable: string;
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
 * its invoice will be issued without anyone doing anything. An order the tenant
 * does not have is `null`.
 */
export async function getZatcaSaleInvoice(tenantId: string, orderId: string): Promise<ZatcaSaleInvoice | null> {
  return withTenant(tenantId, async (tx) => {
    const [config] = await tx.select({
      activationStatus: zatcaTenantConfig.activationStatus,
      nameAr: zatcaTenantConfig.sellerNameAr, nameEn: zatcaTenantConfig.sellerNameEn,
      vatNumber: zatcaTenantConfig.vatNumber, address: zatcaTenantConfig.addressJson,
    }).from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1);
    if (!config || config.activationStatus !== "active") return null;
    // An order this tenant does not have (another tenant's id, a made-up one) has
    // no tax invoice to describe — not a "pending" one.
    const [order] = await tx.select({ id: orders.id, total: orders.total }).from(orders)
      .where(and(eq(orders.tenantId, tenantId), eq(orders.id, orderId))).limit(1);
    if (!order) return null;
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
    const payable = quotient2(order.total);
    if (issued) {
      return { state: "issued", payable, invoiceNumber: issued.invoiceNumber, qrPayload: issued.qrPayload, issuedAt: issued.issuedAt, seller };
    }
    const state: ZatcaInvoiceState = rows.length > 0 && rows.every((row) => row.status === "failed") ? "not_issued" : "pending";
    return { state, payable, invoiceNumber: null, qrPayload: null, issuedAt: null, seller };
  });
}

/**
 * The tax-invoice block as the POS and the order page receive it.
 *
 * IT RIDES THE EXISTING FISCAL WIRE SHAPE. `/api/pos/v1/sales/:id/fiscal` has
 * always returned ETA's `SaleFiscalStatus`; a till build that predates ZATCA
 * reads `docType`, `status` and `qrImageDataUrl` from whatever comes back. So a
 * Saudi sale answers with those fields filled in the way that makes such a till
 * do the right thing (print the QR once there is one), and carries everything
 * a ZATCA-aware surface needs in `zatca`. The ETA-named identifiers are null:
 * they do not exist for a Saudi document.
 */
export type ZatcaSaleFiscal = {
  docType: "e_receipt";
  status: "pending" | "accepted" | "failed";
  etaUuid: null;
  etaLongId: null;
  qrPayload: string | null;
  /** `data:image/png;base64,…` of a QR encoding `qrPayload` exactly; null until the invoice is issued. */
  qrImageDataUrl: string | null;
  zatca: {
    state: ZatcaInvoiceState;
    invoiceNumber: string | null;
    /** ISO-8601 instant the tax invoice was issued. */
    issuedAt: string | null;
    seller: ZatcaSeller;
    /**
     * THE INVOICE'S OWN FIGURES, read back from its QR (tags 4 and 5) — what
     * was signed, not a recomputation from the order. They can differ from the
     * order's stored VAT by design: a delivery fee carries its VAT inside it,
     * and a VAT-inclusive price may leave a one-halala rounding amount. A
     * surface showing "total VAT" on a tax invoice shows THESE. Null until issued.
     */
    totals: {
      totalExclVat: string;
      vatTotal: string;
      /** Invoice total with VAT (BT-112). */
      totalWithVat: string;
      /** Rounding amount (BT-114): `payable - totalWithVat`; `0.00` for most sales. */
      rounding: string;
      /** Amount payable — what the customer paid. ONE consistent set to print:
       *  excl. VAT + VAT = total with VAT; + rounding = payable. */
      payable: string;
    } | null;
  };
};

const WIRE_STATUS: Readonly<Record<ZatcaInvoiceState, ZatcaSaleFiscal["status"]>> = {
  issued: "accepted", pending: "pending", not_issued: "failed",
};

function invoiceTotals(qrPayload: string, payable: string): NonNullable<ZatcaSaleFiscal["zatca"]["totals"]> {
  const { totalWithVat, vatTotal } = decodeQr(qrPayload);
  return {
    totalWithVat, vatTotal,
    totalExclVat: subtractDecimal("total excluding VAT", totalWithVat, vatTotal),
    rounding: quotient2(subtractDecimal("rounding amount", payable, totalWithVat)),
    payable,
  };
}

/** A Postgres `numeric` ("115", "1.5") as exactly two decimals. */
function quotient2(value: string): string {
  const [whole, fraction = ""] = value.split(".");
  return `${whole}.${fraction.padEnd(2, "0").slice(0, 2)}`;
}

/** `getZatcaSaleInvoice` in wire form, QR rendered. Null when the tenant does
 *  not issue ZATCA invoices — the caller then answers exactly as it always has. */
export async function getZatcaSaleFiscal(tenantId: string, orderId: string): Promise<ZatcaSaleFiscal | null> {
  const invoice = await getZatcaSaleInvoice(tenantId, orderId);
  if (!invoice) return null;
  return {
    docType: "e_receipt",
    status: WIRE_STATUS[invoice.state],
    etaUuid: null,
    etaLongId: null,
    qrPayload: invoice.qrPayload,
    qrImageDataUrl: invoice.qrPayload ? await QRCode.toDataURL(invoice.qrPayload) : null,
    zatca: {
      state: invoice.state, invoiceNumber: invoice.invoiceNumber,
      issuedAt: invoice.issuedAt ? invoice.issuedAt.toISOString() : null, seller: invoice.seller,
      totals: invoice.qrPayload ? invoiceTotals(invoice.qrPayload, invoice.payable) : null,
    },
  };
}

/**
 * `last_error` as an OWNER may see it.
 *
 * The stored text is written for whoever fixes the deployment and can name its
 * settings (an environment key, for one). That name belongs in the server log —
 * where `blockZatcaRow` writes it — not on the owner's dashboard. So a cause
 * that is deployment setup shows only a reference code to quote to support,
 * and anything else has upper-snake-case identifiers scrubbed as a second line
 * of defence.
 */
function ownerSafeDetail(problemCode: string | null, lastError: string | null): string | null {
  if (!lastError) return null;
  if (problemCode && alertCause(problemCode) === "zatca-server-setup") return `Support reference: ${problemCode}`;
  return lastError.replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, "[server setting]");
}

/**
 * What the till is told with its catalog (the ZATCA counterpart of the
 * `fiscalEnabled` flag it gets for ETA):
 *
 *   off      this tenant does not issue ZATCA invoices — the till behaves as ever;
 *   issuing  a sale gets its tax invoice as it is rung;
 *   paused   the tenant is live but nothing can be signed right now (no active
 *            default device, or the production gate is closed). Sales still go
 *            through; receipts say the tax invoice is pending, and the till says
 *            why the QR is missing instead of looking broken.
 */
export type ZatcaTillState = "off" | "issuing" | "paused";

export async function zatcaTillState(tenantId: string): Promise<ZatcaTillState> {
  return withTenant(tenantId, async (tx) => {
    const [config] = await tx.select({
      activationStatus: zatcaTenantConfig.activationStatus, environment: zatcaTenantConfig.environment,
      defaultEgsUnitId: zatcaTenantConfig.defaultEgsUnitId,
    }).from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1);
    if (!config || config.activationStatus !== "active") return "off";
    if (config.environment === "production" && !productionGateOpen()) return "paused";
    const [active] = await tx.select({ id: zatcaEgsUnits.id }).from(zatcaEgsUnits)
      .where(and(eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.status, "active"))).limit(1);
    return active ? "issuing" : "paused";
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
  /** Detail an owner may read — never a deployment setting's name (see `ownerSafeDetail`). */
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
            and ${zatcaSubmissions.problemCode} not in ('zatca-transport', 'zatca-unexpected'))
        or (${zatcaSubmissions.status} = 'pending' and ${zatcaSubmissions.problemCode} = 'zatca-unexpected'
            and ${zatcaSubmissions.attempts} >= ${UNEXPECTED_SURFACE_AFTER})
        or (${zatcaSubmissions.status} = 'rejected' and not exists (
              select 1 from zatca_submissions newer where newer.supersedes_id = ${zatcaSubmissions.id}))
      )`,
    ))
    .orderBy(desc(zatcaSubmissions.createdAt))
    .limit(opts.limit ?? 100));
  return rows.map((row) => ({
    submissionId: row.submissionId, kind: row.kind, orderId: row.orderId, orderNumber: row.orderNumber,
    status: row.status, issued: row.uuid !== null, invoiceNumber: row.invoiceNumber, problemCode: row.problemCode,
    ownerMessage: ownerMessage(row.problemCode ?? "").body, lastError: ownerSafeDetail(row.problemCode, row.lastError),
    createdAt: row.createdAt,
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
  /** Detail an owner may read — never a deployment setting's name (see `ownerSafeDetail`). */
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
      lastError: ownerSafeDetail(row.problemCode, row.lastError),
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
