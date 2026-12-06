import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Receipt, ReprintTotals, ZatcaTotals, type ReceiptData, type ReceiptFiscal } from "./Receipt";

/**
 * The receipt renders to a string with `react-dom/server` — the renderer has no
 * DOM harness (SyncBadge.test.ts says as much), and static markup is both the
 * strongest and the cheapest assertion available here: it makes "renders exactly
 * as it did before ETA existed" an exact string comparison rather than a hunt
 * for absent selectors.
 */

const QR = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg";
const UUID = "5b2c1f0e8a7d4c3b9e6f10a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6";

const SALE: ReceiptData = {
  orderNumber: "1042",
  lines: [
    { productId: "p1", name: "Flat white", quantity: 2, selectedOptionIds: [], unitPrice: 45 },
    { productId: "p2", name: "Croissant", quantity: 1, selectedOptionIds: [], unitPrice: 35.4 },
  ],
  subtotal: 125.4,
  discountAmount: 0,
  serviceChargeAmount: 12.54,
  vatAmount: 19.31,
  total: 157.25,
  tenders: [{ method: "cash", amount: 200 }],
  changeAmount: 42.75,
  cashierName: "Nadia",
  timestamp: "2026-08-31T09:15:00.000Z",
  synced: true,
};

const LONG_ID = "BFNGXFA17265TQX34";

const fiscal = (over: Partial<ReceiptFiscal> = {}): ReceiptFiscal => ({
  docType: "e_receipt",
  status: "pending",
  etaUuid: UUID,
  etaLongId: null,
  qrImageDataUrl: QR,
  ...over,
});

/** A B2B sale: filed as an `e_invoice`, so no QR exists at any point in its life
 *  and ETA's assigned long id is the only identity it can ever show. */
const invoice = (over: Partial<ReceiptFiscal> = {}): ReceiptFiscal =>
  fiscal({ docType: "e_invoice", etaUuid: null, qrImageDataUrl: null, ...over });

/** The receipt as it printed before this task — the `fiscal` prop is not passed
 *  at all, which is exactly how every screen called it. */
const baseline = renderToStaticMarkup(
  <Receipt data={SALE} onPrint={() => {}} onNewOrder={() => {}} />,
);

const render = (f: ReceiptFiscal | null) =>
  renderToStaticMarkup(<Receipt data={SALE} fiscal={f} onPrint={() => {}} onNewOrder={() => {}} />);

const FOOTER_RE = /<div class="mt-4 border-t border-dashed border-border pt-3 text-center">.*?<\/div>/;

/** Strips the fiscal block — which contains no nested `div` — so the rest of the
 *  receipt can be compared against the baseline character for character. */
const withoutFooter = (html: string) => html.replace(FOOTER_RE, "");

describe("no fiscal record", () => {
  it("renders the receipt exactly as it did before ETA — the country gate's guarantee", () => {
    // `null` is the endpoint's ORDINARY answer: every non-EG tenant, and every
    // EG sale in the moment before its enqueue lands.
    expect(render(null)).toBe(baseline);
    expect(baseline).not.toContain("ETA");
    expect(baseline).not.toContain("Fiscal receipt");
    expect(baseline).not.toContain("<img");
  });
});

describe("the footer's own shape", () => {
  it("nests no `div` — the invariant `withoutFooter` depends on", () => {
    // The strip above is non-greedy, so it stops at the FIRST `</div>`. Let the
    // footer grow a nested div and it would cut short, and every "unchanged
    // apart from the footer" comparison below would fail at once for a reason
    // none of them names. This one names it.
    const footer = render(fiscal({ status: "rejected" })).match(FOOTER_RE)?.[0];
    expect(footer).toBeDefined();
    expect(footer!.match(/<div/g)).toHaveLength(1);
    expect(footer!.match(/<\/div>/g)).toHaveLength(1);
  });
});

describe("the QR prints as soon as it exists", () => {
  it("shows the QR and the uuid at `pending` — the customer copy carries the code at issuance", () => {
    // The row is finalized inline at sale time, so the QR exists long before
    // ETA has an opinion. Gating it on `accepted` would hand the customer a
    // receipt with no code on it.
    const html = render(fiscal({ status: "pending" }));
    expect(html).toContain(`<img src="${QR}"`);
    expect(html).toContain(`ETA UUID: ${UUID}`);
    expect(html).not.toContain("Fiscal receipt pending");
    expect(withoutFooter(html)).toBe(baseline);
  });

  it("shows the same block at `submitted` and at `accepted`", () => {
    for (const status of ["submitted", "accepted"] as const) {
      const html = render(fiscal({ status }));
      expect(html).toContain(`<img src="${QR}"`);
      expect(html).toContain(`ETA UUID: ${UUID}`);
      expect(withoutFooter(html)).toBe(baseline);
    }
  });

  it("says so when the row exists but has not been finalized yet", () => {
    const html = render(fiscal({ status: "pending", etaUuid: null, qrImageDataUrl: null }));
    expect(html).toContain("Fiscal receipt pending");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("ETA UUID");
    expect(withoutFooter(html)).toBe(baseline);
  });
});

describe("rejected", () => {
  it("keeps the QR and uuid and adds a non-blocking note — the sale stands", () => {
    const html = render(fiscal({ status: "rejected" }));
    expect(html).toContain(`<img src="${QR}"`);
    expect(html).toContain(`ETA UUID: ${UUID}`);
    expect(html).toContain("Fiscal receipt rejected — correction pending");
    // Nothing about the sale itself changes: totals, tenders and change are
    // character-for-character what they were.
    expect(withoutFooter(html)).toBe(baseline);
  });

  it("falls back to the pending line when there is no QR to keep", () => {
    const html = render(fiscal({ status: "rejected", etaUuid: null, qrImageDataUrl: null }));
    expect(html).toContain("Fiscal receipt pending");
    expect(html).toContain("Fiscal receipt rejected — correction pending");
    expect(html).not.toContain("<img");
  });
});

describe("the B2B tax-invoice footer", () => {
  it("says the number is pending while the invoice is in flight, and shows NO QR", () => {
    // A tax invoice has no QR at any point — ETA assigns the identity when the
    // document is submitted, so there is nothing to encode at issuance and
    // nothing to encode afterwards either.
    for (const status of ["pending", "submitted", "failed"] as const) {
      const html = render(invoice({ status }));
      expect(html).toContain("Tax invoice — pending ETA number");
      expect(html).not.toContain("<img");
      expect(html).not.toContain("ETA UUID");
      // Not the consumer wording: "Fiscal receipt pending" would tell a business
      // buyer they are holding a receipt, which is the one thing they are not.
      expect(html).not.toContain("Fiscal receipt");
      // Everything above the footer is character-for-character the sale.
      expect(withoutFooter(html)).toBe(baseline);
    }
  });

  it("prints ETA's own document number once the invoice is accepted", () => {
    const html = render(invoice({ status: "accepted", etaLongId: LONG_ID }));
    expect(html).toContain(`Tax invoice — ETA number: ${LONG_ID}`);
    expect(html).not.toContain("pending ETA number");
    expect(html).not.toContain("<img");
    expect(withoutFooter(html)).toBe(baseline);
  });

  it("stays on the pending line when ETA accepted but named no number", () => {
    // Reachable: acceptance and the assigned long id arrive from different
    // reads. Printing "ETA number: " with nothing after it would be worse than
    // saying it is still coming.
    const html = render(invoice({ status: "accepted", etaLongId: null }));
    expect(html).toContain("Tax invoice — pending ETA number");
    expect(html).not.toContain("ETA number:");
  });

  it("notes a rejection without ever printing a QR", () => {
    const html = render(invoice({ status: "rejected" }));
    expect(html).toContain("Tax invoice — pending ETA number");
    expect(html).toContain("Tax invoice rejected — correction pending");
    expect(html).not.toContain("Fiscal receipt rejected");
    expect(html).not.toContain("<img");
    expect(withoutFooter(html)).toBe(baseline);
  });

  it("nests no `div` either, so `withoutFooter` holds for both families", () => {
    const footer = render(invoice({ status: "rejected" })).match(FOOTER_RE)?.[0];
    expect(footer).toBeDefined();
    expect(footer!.match(/<div/g)).toHaveLength(1);
    expect(footer!.match(/<\/div>/g)).toHaveLength(1);
  });

  it("splits on docType, not on the absence of a QR", () => {
    // THE REGRESSION THIS PINS. An `e_receipt` in the seconds before its
    // finalization lands also has no QR — inferring the family from that
    // absence would print tax-invoice wording on an ordinary consumer sale.
    const unfinalizedReceipt = fiscal({ status: "pending", etaUuid: null, qrImageDataUrl: null });
    const html = render(unfinalizedReceipt);
    expect(html).toContain("Fiscal receipt pending");
    expect(html).not.toContain("Tax invoice");
  });
});

describe("failed", () => {
  it("prints the code like any other in-flight state — the worker is still retrying", () => {
    const html = render(fiscal({ status: "failed" }));
    expect(html).toContain(`<img src="${QR}"`);
    expect(html).not.toContain("rejected");
    expect(withoutFooter(html)).toBe(baseline);
  });
});

describe("the first fiscal read still in flight (EG)", () => {
  const renderFetching = (f: ReceiptFiscal | null) =>
    renderToStaticMarkup(
      <Receipt data={SALE} fiscal={f} fiscalFetching onPrint={() => {}} onNewOrder={() => {}} />,
    );

  it("says the code is on its way instead of printing a footer-less, non-fiscal-looking copy", () => {
    const html = renderFetching(null);
    expect(html).toContain("Fetching fiscal code…");
    expect(html).not.toContain("<img");
    // Only the footer differs from the pre-ETA receipt.
    expect(withoutFooter(html)).toBe(baseline);
  });

  it("gives way to the real footer the moment the record arrives", () => {
    const html = renderFetching(fiscal());
    expect(html).not.toContain("Fetching fiscal code");
    expect(html).toContain(`src="${QR}"`);
  });

  it("is off by default — a non-EG receipt never shows it", () => {
    expect(render(null)).not.toContain("Fetching fiscal code");
  });
});

describe("the QR image source", () => {
  it("renders only a PNG data URL — anything else falls back to the pending line", () => {
    for (const src of ["https://evil.example/qr.png", "javascript:alert(1)", "data:image/svg+xml;base64,PHN2Zz4=", "data:text/html,hi"]) {
      const html = render(fiscal({ qrImageDataUrl: src }));
      expect(html, src).not.toContain("<img");
      expect(html, src).toContain("Fiscal receipt pending");
    }
    expect(render(fiscal())).toContain(`src="${QR}"`);
  });
});

/**
 * Saudi Arabia (ZATCA). The sale's fiscal record carries a `zatca` block, and
 * the receipt becomes a SIMPLIFIED TAX INVOICE: bilingual title, the seller's
 * tax identity, the invoice number and issue time, bilingual tax totals, and
 * the QR.
 */
describe("a Saudi simplified tax invoice", () => {
  const SELLER = {
    nameAr: "مطعم الاختبار", nameEn: "Test Diner", vatNumber: "399999999900003",
    address: { street: "الأمير سلطان", buildingNumber: "2322", district: "المربع", city: "الرياض", postalCode: "23333" },
  };
  const zatca = (over: Partial<NonNullable<ReceiptFiscal["zatca"]>> = {}, qr: string | null = QR): ReceiptFiscal => ({
    docType: "e_receipt", status: "accepted", etaUuid: null, etaLongId: null, qrImageDataUrl: qr,
    zatca: { state: "issued", invoiceNumber: "1042", issuedAt: "2026-12-06T21:30:15.000Z", seller: SELLER, ...over },
  });

  it("is titled as a simplified tax invoice in Arabic and English", () => {
    const html = render(zatca());
    expect(html).toContain("فاتورة ضريبية مبسطة");
    expect(html).toContain("Simplified Tax Invoice");
  });

  it("names the seller, its VAT number and its address", () => {
    const html = render(zatca());
    expect(html).toContain("مطعم الاختبار");
    expect(html).toContain("Test Diner");
    expect(html).toContain("الرقم الضريبي / VAT No.");
    expect(html).toContain("399999999900003");
    expect(html).toContain("2322 الأمير سلطان، المربع، الرياض 23333");
  });

  it("shows the invoice number and the issue date and time in Saudi time", () => {
    const html = render(zatca());
    expect(html).toContain("رقم الفاتورة / Invoice No.");
    expect(html).toContain("1042");
    // 21:30:15 UTC on the 6th is 00:30:15 on the 7th in Riyadh.
    expect(html).toContain("2026-12-07 00:30:15");
  });

  it("labels the totals bilingually, in SAR: excluding VAT, VAT 15%, including VAT", () => {
    const html = render(zatca());
    expect(html).toContain("الإجمالي غير شامل الضريبة / Total excl. VAT");
    expect(html).toContain("ضريبة القيمة المضافة / VAT");
    expect(html).toContain("الإجمالي شامل الضريبة / Total incl. VAT (SAR)");
    // The amounts are the sale's own: 157.25 total, 19.31 VAT, 137.94 before VAT.
    expect(html).toContain("137.94");
    expect(html).toContain("19.31");
    expect(html).toContain("157.25");
  });

  it("prints the signed invoice's own VAT and net figures when the server sends them", () => {
    // e.g. a delivery fee whose VAT sits inside it: the invoice states more VAT than the sale line.
    const html = render(zatca({ totals: { totalExclVat: "136.74", vatTotal: "20.51", totalWithVat: "157.25", rounding: "0.00", payable: "157.25" } }));
    expect(html).toContain("136.74");
    expect(html).toContain("20.51");
    expect(html).not.toContain("19.31");
  });

  it("prints the QR", () => {
    expect(render(zatca())).toContain(`<img src="${QR}" alt="ZATCA tax invoice QR"`);
  });

  it("says the invoice is on its way while pending — no QR, no reason", () => {
    const html = render(zatca({ state: "pending", invoiceNumber: null, issuedAt: null }, null));
    expect(html).toContain("الفاتورة الضريبية قيد الإصدار");
    expect(html).toContain("Tax invoice pending — it will be issued automatically");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("Invoice No.");
  });

  it("says so plainly when the invoice could not be issued — no QR, no reason", () => {
    const html = render(zatca({ state: "not_issued", invoiceNumber: null, issuedAt: null }, null));
    expect(html).toContain("تعذر إصدار الفاتورة الضريبية");
    expect(html).toContain("Tax invoice could not be issued — the store has been notified");
    expect(html).not.toContain("<img");
  });

  it("shows one consistent set of figures when the invoice total and the amount paid differ by rounding", () => {
    const html = render(zatca({ totals: { totalExclVat: "136.74", vatTotal: "20.52", totalWithVat: "157.26", rounding: "-0.01", payable: "157.25" } }));
    // excl. VAT + VAT = total incl. VAT; + rounding = amount due.
    for (const figure of ["136.74", "20.52", "157.26", "-0.01", "157.25"]) expect(html).toContain(figure);
    expect(html).toContain("التقريب / Rounding");
    expect(html).toContain("المبلغ المستحق / Amount due (SAR)");
  });

  it("shows no rounding line when there is none", () => {
    const html = render(zatca({ totals: { totalExclVat: "137.94", vatTotal: "19.31", totalWithVat: "157.25", rounding: "0.00", payable: "157.25" } }));
    expect(html).not.toContain("Rounding");
    expect(html).toContain("الإجمالي شامل الضريبة / Total incl. VAT (SAR)");
  });

  it("says the tax invoice is pending when the till has no fiscal record yet — fetching, offline, or paused", () => {
    const waiting = (fetching: boolean) => renderToStaticMarkup(
      <Receipt data={SALE} fiscal={null} fiscalFetching={fetching} taxInvoice="issuing" onPrint={() => {}} onNewOrder={() => {}} />,
    );
    for (const html of [waiting(true), waiting(false)]) {
      expect(html).toContain("الفاتورة الضريبية قيد الإصدار");
      expect(html).toContain("Tax invoice pending — it will be issued automatically");
      expect(html).not.toMatch(/ETA|Fetching fiscal code/);
    }
    const paused = renderToStaticMarkup(
      <Receipt data={SALE} fiscal={null} taxInvoice="paused" onPrint={() => {}} onNewOrder={() => {}} />,
    );
    expect(paused).toContain("Tax invoice pending — it will be issued automatically");
  });

  it("tells the cashier, off the printed slip, when tax invoicing is paused for the store", () => {
    const paused = renderToStaticMarkup(
      <Receipt data={SALE} fiscal={null} taxInvoice="paused" onPrint={() => {}} onNewOrder={() => {}} />,
    );
    expect(paused).toContain("Tax invoices are paused for this store");
    // On screen only: it is inside the no-print strip, not the receipt.
    expect(paused.indexOf("Tax invoices are paused")).toBeGreaterThan(paused.indexOf('class="no-print'));
    const issuing = renderToStaticMarkup(
      <Receipt data={SALE} fiscal={null} taxInvoice="issuing" onPrint={() => {}} onNewOrder={() => {}} />,
    );
    expect(issuing).not.toContain("Tax invoices are paused");
  });

  it("leaves a non-Saudi receipt with no fiscal record exactly as it was", () => {
    expect(renderToStaticMarkup(<Receipt data={SALE} fiscal={null} taxInvoice="off" onPrint={() => {}} onNewOrder={() => {}} />)).toBe(baseline);
  });

  it("never shows ETA wording on a Saudi receipt", () => {
    expect(render(zatca())).not.toMatch(/ETA|Fiscal receipt/);
  });

  it("leaves a receipt with no zatca block exactly as it was", () => {
    expect(render(fiscal())).not.toContain("Simplified Tax Invoice");
    expect(withoutFooter(render(fiscal()))).toBe(baseline);
  });
});

describe("the Saudi totals on a reprint slip", () => {
  const totals = { totalExclVat: "100.00", vatTotal: "15.00", totalWithVat: "115.00", rounding: "0.00", payable: "115.00" };

  it("prints the VAT total — which a simplified tax invoice must show — from the invoice's own figures", () => {
    const html = renderToStaticMarkup(<ZatcaTotals totals={totals} />);
    expect(html).toContain("الإجمالي غير شامل الضريبة / Total excl. VAT");
    expect(html).toContain("ضريبة القيمة المضافة / VAT");
    for (const figure of ["100.00", "15.00", "115.00"]) expect(html).toContain(figure);
  });

  it("prints nothing when the server sent no figures", () => {
    expect(renderToStaticMarkup(<ZatcaTotals totals={null} />)).toBe("");
  });
});

describe("the totals block of a reprint slip", () => {
  const count = (html: string, needle: string) => html.split(needle).length - 1;

  it("is the one TOTAL line it always was when there is no Saudi invoice", () => {
    for (const zatcaTotals of [undefined, null]) {
      expect(renderToStaticMarkup(<ReprintTotals total="115" zatcaTotals={zatcaTotals} />)).toBe(
        '<div class="flex justify-between font-bold"><span>TOTAL</span><span>115.00</span></div>',
      );
    }
  });

  it("states a Saudi invoice's total once — as the total including VAT, not a second TOTAL line", () => {
    const html = renderToStaticMarkup(
      <ReprintTotals total="115" zatcaTotals={{ totalExclVat: "100.00", vatTotal: "15.00", totalWithVat: "115.00", rounding: "0.00", payable: "115.00" }} />,
    );
    expect(html).not.toContain("TOTAL");
    expect(count(html, "115.00")).toBe(1);
    expect(html).toContain('<p class="flex justify-between font-bold text-ink"><span>الإجمالي شامل الضريبة / Total incl. VAT (SAR)</span><span>115.00</span></p>');
  });

  it("ends on the amount due when the invoice total and the amount paid differ by rounding", () => {
    const html = renderToStaticMarkup(
      <ReprintTotals total="1.72" zatcaTotals={{ totalExclVat: "1.50", vatTotal: "0.23", totalWithVat: "1.73", rounding: "-0.01", payable: "1.72" }} />,
    );
    expect(html).not.toContain("TOTAL");
    for (const figure of ["1.50", "0.23", "1.73", "-0.01"]) expect(count(html, figure)).toBe(1);
    expect(html).toContain('<p class="flex justify-between font-bold text-ink"><span>المبلغ المستحق / Amount due (SAR)</span><span>1.72</span></p>');
    expect(count(html, "font-bold")).toBe(1);
  });

  it("reads an older server's figures (no rounding, no amount payable) as an invoice without rounding", () => {
    const html = renderToStaticMarkup(
      <ReprintTotals total="115" zatcaTotals={{ totalExclVat: "100.00", vatTotal: "15.00", totalWithVat: "115.00" }} />,
    );
    expect(html).not.toContain("Rounding");
    expect(html).toContain("Total incl. VAT (SAR)</span><span>115.00");
  });
});
