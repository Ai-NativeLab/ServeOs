import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { recordOrdersExport } from "@/server/audit/read-events";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { addOrderNote } from "./notes";
import { assignOrder } from "./assignment";
import { csvCell, exportOrdersCsv, planOrdersExport, EXPORT_ROW_CAP, UTF8_BOM } from "./export";
import { seedOrderingTenant, insertOrders } from "./test-helpers";

const TZ = "Africa/Cairo";

async function collect(gen: AsyncGenerator<string>): Promise<string> {
  let out = "";
  for await (const chunk of gen) out += chunk;
  return out;
}
/** Splits a CSV into rows of cells, honouring quotes — enough of a reader to check what Excel would see. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\r" && text[i + 1] === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; i++; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

describe("csvCell", () => {
  it("quotes commas, quotes and line breaks", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(csvCell(null)).toBe("");
    expect(csvCell(42)).toBe("42");
  });

  it("defuses spreadsheet formulas: a leading = + - @ tab or CR is prefixed with an apostrophe", () => {
    expect(csvCell("=HYPERLINK(\"http://evil\",\"x\")")).toBe("\"'=HYPERLINK(\"\"http://evil\"\",\"\"x\"\")\"");
    expect(csvCell("+201012345678")).toBe("'+201012345678");
    expect(csvCell("-2+3")).toBe("'-2+3");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("\t=1+1")).toBe("'\t=1+1");
    expect(csvCell("\r=1+1")).toBe("\"'\r=1+1\"");
    // Leading whitespace does not hide a formula from Excel, so it does not hide it from the guard.
    expect(csvCell("  =1+1")).toBe("'  =1+1");
    // An ordinary value containing those characters later on is untouched.
    expect(csvCell("Mona = best")).toBe("Mona = best");
  });

  it("defuses the full-width forms too, which some spreadsheets read as = + - @", () => {
    expect(csvCell("\uFF1DHYPERLINK(1)")).toBe("'\uFF1DHYPERLINK(1)"); // ＝
    expect(csvCell("\uFF0B1+1")).toBe("'\uFF0B1+1"); // ＋
    expect(csvCell("\uFF0D1+1")).toBe("'\uFF0D1+1"); // －
    expect(csvCell("\uFF20SUM(A1)")).toBe("'\uFF20SUM(A1)"); // ＠
    expect(csvCell(" \uFF1D1+1")).toBe("' \uFF1D1+1");
  });
});

describe("exportOrdersCsv", () => {
  it("starts with a UTF-8 byte-order mark, a header row, and CRLF line endings", async () => {
    const f = await seedOrderingTenant("exp-1");
    await insertOrders(f, [{ customerName: "محمد علي", customerPhone: "01012345678" }]);
    const csv = await collect(exportOrdersCsv(f.tenantId, {}, { timezone: TZ }));
    expect(csv.startsWith(UTF8_BOM)).toBe(true);
    expect(Buffer.from(csv, "utf8").subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const rows = parseCsv(csv.slice(1));
    expect(rows[0].slice(0, 7)).toEqual(["Order number", "Placed at", "Status", "Channel", "Fulfilment", "Customer name", "Customer phone"]);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain("محمد علي");
    expect(csv.endsWith("\r\n")).toBe(true);
    expect(csv.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("writes one row per order with its details, in the tenant's time", async () => {
    const f = await seedOrderingTenant("exp-2");
    const [id] = await insertOrders(f, [{
      placedAt: new Date("2026-01-09T22:30:00Z"), // 00:30 on the 10th in Cairo
      status: "confirmed", channel: "whatsapp", fulfillmentType: "delivery", customerName: "Mona, Hassan", customerPhone: "+201011112222",
      deliveryAreaNameSnapshot: "Maadi", deliveryAddressText: "12 Road 9\nFlat 3", notes: "=cmd|' /C calc'!A0",
      paymentMethod: "instapay", paymentStatus: "paid", subtotal: "100.00", discountAmount: "10.00", vatAmount: "14.00",
      deliveryFee: "25.00", total: "129.00",
    }]);
    await assignOrder(f.tenantId, id, f.userId, { actorUserId: f.userId });

    const rows = parseCsv((await collect(exportOrdersCsv(f.tenantId, {}, { timezone: TZ }))).slice(1));
    const record = Object.fromEntries(rows[0].map((h, i) => [h, rows[1][i]]));
    expect(record).toMatchObject({
      "Order number": "1", "Placed at": "2026-01-10 00:30", "Status": "confirmed", "Channel": "whatsapp", "Fulfilment": "delivery",
      "Customer name": "Mona, Hassan", "Customer phone": "'+201011112222", "Delivery area": "Maadi",
      "Delivery address": "12 Road 9\nFlat 3", "Customer note": "'=cmd|' /C calc'!A0",
      "Payment method": "instapay", "Payment status": "paid", "Discount": "10.00", "VAT": "14.00", "Delivery fee": "25.00",
      "Total": "129.00", "Branch": "Main", "Assigned to": "Staff",
    });
  });

  it("respects the filters and never includes another tenant's orders or a staff note", async () => {
    const a = await seedOrderingTenant("exp-3a");
    const b = await seedOrderingTenant("exp-3b");
    const [noted] = await insertOrders(a, [{ status: "pending", customerName: "Keep Me" }, { status: "completed", customerName: "Filtered Out" }]);
    await insertOrders(b, [{ status: "pending", customerName: "Other Tenant" }]);
    await addOrderNote(a.tenantId, noted, { body: "STAFF-ONLY-MARKER" }, { actorUserId: a.userId });

    const csv = await collect(exportOrdersCsv(a.tenantId, { statuses: ["pending"] }, { timezone: TZ }));
    expect(csv).toContain("Keep Me");
    expect(csv).not.toContain("Filtered Out");
    expect(csv).not.toContain("Other Tenant");
    expect(csv).not.toContain("STAFF-ONLY-MARKER");
  });

  it("stops at the row cap, across batches, and ends with a notice row saying so", async () => {
    const f = await seedOrderingTenant("exp-4");
    await insertOrders(f, Array.from({ length: 12 }, (_, i) => ({ placedAt: new Date(Date.UTC(2026, 0, 1, 0, i)) })));

    const capped = parseCsv((await collect(exportOrdersCsv(f.tenantId, {}, { timezone: TZ, rowCap: 10, batchSize: 4 }))).slice(1));
    expect(capped).toHaveLength(1 + 10 + 1);
    expect(capped.slice(1, 11).map((r) => r[0])).toEqual(["12", "11", "10", "9", "8", "7", "6", "5", "4", "3"]);
    expect(capped[11][0]).toMatch(/stopped at 10 orders.*narrow the filters/i);
    expect(capped[11][0]).toMatch(/توقف التصدير/);

    const exact = parseCsv((await collect(exportOrdersCsv(f.tenantId, {}, { timezone: TZ, rowCap: 12, batchSize: 5 }))).slice(1));
    expect(exact).toHaveLength(1 + 12); // exactly at the cap is not truncated: no notice
    expect(EXPORT_ROW_CAP).toBe(10_000);
  });
});

describe("planOrdersExport", () => {
  it("says up front whether the export will be truncated", async () => {
    const f = await seedOrderingTenant("exp-5");
    await insertOrders(f, Array.from({ length: 6 }, () => ({})));
    expect(await planOrdersExport(f.tenantId, {}, { timezone: TZ, rowCap: 5 })).toEqual({ truncated: true, rowCap: 5 });
    expect(await planOrdersExport(f.tenantId, {}, { timezone: TZ, rowCap: 6 })).toEqual({ truncated: false, rowCap: 6 });
    expect(await planOrdersExport(f.tenantId, { q: "nobody" }, { timezone: TZ, rowCap: 5 })).toEqual({ truncated: false, rowCap: 5 });
  });
});

describe("recordOrdersExport", () => {
  it("logs the export as a sensitive read: who, which filters, which fields — never the search term", async () => {
    const f = await seedOrderingTenant("exp-6");
    await recordOrdersExport(f.tenantId, {
      filters: { q: "Mona Hassan", statuses: ["pending"], dateFrom: "2026-01-01" }, rowCap: 10_000, truncated: false,
    }, { actorUserId: f.userId, fingerprint: emptyFingerprint(), roleKey: "manager" });

    const [event] = await withTenant(f.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "data.exported")));
    expect(event.actorUserId).toBe(f.userId);
    expect(event.entityType).toBe("order");
    expect(event.metadata).toMatchObject({
      format: "csv", rowCap: 10_000, truncated: false, roleKey: "manager",
      filters: { hasSearchTerm: true, statuses: ["pending"], dateFrom: "2026-01-01" },
    });
    expect((event.metadata as { fields: string[] }).fields).toEqual(expect.arrayContaining(["customerName", "customerPhone", "deliveryAddressText"]));
    expect(JSON.stringify(event)).not.toContain("Mona");
  });
});
