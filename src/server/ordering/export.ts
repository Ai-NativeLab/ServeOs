import { searchOrderRecords, matchesMoreThan, type OrderSearchFilters, type OrderRecord } from "./search";

/**
 * CSV export of the filtered order list (G7, spec §9).
 *
 * Read-only: nothing here writes, and the audit event for an export
 * (`data.exported`) is recorded by the route before the first byte is sent —
 * see `recordOrdersExport`. Staff notes are not exported: this file does not
 * import them and `searchOrderRecords` carries only their count.
 */

/** A longer result is cut here and says so. Enough for a month of a busy store. */
export const EXPORT_ROW_CAP = 10_000;
const EXPORT_BATCH_SIZE = 500;

/** Excel reads a CSV as UTF-8 — and so shows Arabic correctly — only when the
 *  file starts with a byte-order mark. Without it, names arrive as mojibake. */
export const UTF8_BOM = "﻿";
const EOL = "\r\n";

/**
 * One CSV cell.
 *
 * FORMULA INJECTION: a spreadsheet treats a cell starting with `=`, `+`, `-`
 * or `@` as a formula — and a customer chooses their own name, address and
 * note. `=HYPERLINK(...)` in a delivery note would be live in the manager's
 * Excel. Such a cell is prefixed with an apostrophe, which every spreadsheet
 * reads as "this is text" (the OWASP mitigation). Tab and carriage return are
 * guarded too, as are the trigger characters behind leading whitespace, which
 * Excel skips, and so are the full-width forms ＝ ＋ － ＠ (U+FF1D, FF0B, FF0D,
 * FF20), which some spreadsheets fold to their ASCII meaning (#227 review).
 * The cost is that a phone stored as `+20…` exports as `'+20…`:
 * safety over prettiness, deliberately.
 *
 * Numbers are formatted by us and pass through unguarded.
 */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return String(value);
  const guarded = /^[\t\r]|^\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

const csvRow = (cells: (string | number | null | undefined)[]) => cells.map(csvCell).join(",") + EOL;

/** Column heading → the order field it exports (named for the audit event) → the cell. */
const COLUMNS: { header: string; field: string; cell: (r: OrderRecord) => string | number | null }[] = [
  { header: "Order number", field: "orderNumber", cell: (r) => r.order.orderNumber },
  { header: "Placed at", field: "placedAt", cell: (r) => r.placedAtLocal },
  { header: "Status", field: "status", cell: (r) => r.order.status },
  { header: "Channel", field: "channel", cell: (r) => r.order.channel },
  { header: "Fulfilment", field: "fulfillmentType", cell: (r) => r.order.fulfillmentType },
  { header: "Customer name", field: "customerName", cell: (r) => r.order.customerName },
  { header: "Customer phone", field: "customerPhone", cell: (r) => r.order.customerPhone },
  { header: "Delivery area", field: "deliveryAreaName", cell: (r) => r.order.deliveryAreaNameSnapshot },
  { header: "Delivery address", field: "deliveryAddressText", cell: (r) => r.order.deliveryAddressText },
  { header: "Customer note", field: "notes", cell: (r) => r.order.notes },
  { header: "Payment method", field: "paymentMethod", cell: (r) => r.order.paymentMethod },
  { header: "Payment status", field: "paymentStatus", cell: (r) => r.order.paymentStatus },
  { header: "Subtotal", field: "subtotal", cell: (r) => r.order.subtotal },
  { header: "Discount", field: "discountAmount", cell: (r) => r.order.discountAmount },
  { header: "Service charge", field: "serviceChargeAmount", cell: (r) => r.order.serviceChargeAmount ?? "0.00" },
  { header: "VAT", field: "vatAmount", cell: (r) => r.order.vatAmount },
  { header: "Delivery fee", field: "deliveryFee", cell: (r) => r.order.deliveryFee },
  { header: "Total", field: "total", cell: (r) => r.order.total },
  { header: "Branch", field: "branchName", cell: (r) => r.branchName },
  { header: "Assigned to", field: "assigneeName", cell: (r) => r.assigneeName },
];

/** The order fields an export contains — what the audit event says was taken out. */
export const EXPORTED_ORDER_FIELDS: readonly string[] = COLUMNS.map((c) => c.field);

export type ExportOptions = { timezone: string; rowCap?: number; batchSize?: number };

/** Decided before streaming starts, so the response headers and the audit event can say it. */
export async function planOrdersExport(
  tenantId: string, filters: OrderSearchFilters, opts: ExportOptions,
): Promise<{ truncated: boolean; rowCap: number }> {
  const rowCap = opts.rowCap ?? EXPORT_ROW_CAP;
  return { truncated: await matchesMoreThan(tenantId, filters, { timezone: opts.timezone, max: rowCap }), rowCap };
}

export function truncationNotice(rowCap: number): string {
  return `Export stopped at ${rowCap} orders — more orders match. Narrow the filters (for example a shorter date range) and export again. `
    + `/ توقف التصدير عند ${rowCap} طلب — توجد طلبات أخرى مطابقة. ضيّق عوامل التصفية (مثل نطاق تاريخ أقصر) ثم أعد التصدير.`;
}

/**
 * The file, as chunks: BOM + header, then one chunk per batch of rows, read by
 * keyset so memory stays flat however many orders match. Ends with a notice
 * row when the cap cut it short.
 */
export async function* exportOrdersCsv(
  tenantId: string, filters: OrderSearchFilters, opts: ExportOptions,
): AsyncGenerator<string> {
  const rowCap = opts.rowCap ?? EXPORT_ROW_CAP;
  const batchSize = opts.batchSize ?? EXPORT_BATCH_SIZE;
  yield UTF8_BOM + csvRow(COLUMNS.map((c) => c.header));

  let written = 0;
  let cursor: string | undefined;
  let more = true;
  while (more && written < rowCap) {
    const page = await searchOrderRecords(tenantId, filters, {
      timezone: opts.timezone, cursor, limit: Math.min(batchSize, rowCap - written),
    });
    if (page.records.length > 0) yield page.records.map((r) => csvRow(COLUMNS.map((c) => c.cell(r)))).join("");
    written += page.records.length;
    more = page.nextCursor !== null;
    cursor = page.nextCursor ?? undefined;
  }
  if (more) yield csvRow([truncationNotice(rowCap)]);
}
