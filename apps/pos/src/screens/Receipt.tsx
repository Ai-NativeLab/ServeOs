import type { SaleFiscalStatus } from "../../electron/preload";
import type { CartLine } from "../order/cart";

/** What the footer renders of a sale's ETA document — the server's payload minus
 *  `qrPayload`, which is the QR's INPUT and never printed itself. */
export type ReceiptFiscal = Pick<
  SaleFiscalStatus, "docType" | "status" | "etaUuid" | "etaLongId" | "qrImageDataUrl" | "zatca"
>;

type ZatcaBlock = NonNullable<ReceiptFiscal["zatca"]>;

/** Saudi Arabia is UTC+3 all year. A tax invoice states its issue time in Saudi
 *  time whatever zone the till's clock is set to. */
function saudiDateTime(iso: string): string {
  const at = new Date(new Date(iso).getTime() + 3 * 60 * 60 * 1000).toISOString();
  return `${at.slice(0, 10)} ${at.slice(11, 19)}`;
}

/**
 * The head of a Saudi SIMPLIFIED TAX INVOICE: the bilingual title and the
 * seller's tax identity, which a simplified tax invoice must show (seller name,
 * VAT registration number, address), then the invoice number and issue time
 * once the invoice exists. Rendered only for a sale whose fiscal record carries
 * a `zatca` block.
 */
export function ZatcaInvoiceHeader({ zatca }: { zatca: ZatcaBlock }) {
  const { seller } = zatca;
  const address = seller.address;
  return (
    <div className="mt-2 text-center text-xs">
      <p className="font-bold" dir="rtl">فاتورة ضريبية مبسطة</p>
      <p className="font-bold">Simplified Tax Invoice</p>
      <p className="mt-1" dir="rtl">{seller.nameAr}</p>
      {seller.nameEn && <p>{seller.nameEn}</p>}
      <p className="mt-1">الرقم الضريبي / VAT No.: {seller.vatNumber}</p>
      <p dir="rtl">
        {address.buildingNumber} {address.street}{address.additionalStreet ? `، ${address.additionalStreet}` : ""}، {address.district}، {address.city} {address.postalCode}
      </p>
      {zatca.state === "issued" && zatca.invoiceNumber && (
        <p className="mt-1">رقم الفاتورة / Invoice No.: {zatca.invoiceNumber}</p>
      )}
      {zatca.state === "issued" && zatca.issuedAt && (
        <p>تاريخ الإصدار / Issued: {saudiDateTime(zatca.issuedAt)}</p>
      )}
    </div>
  );
}

/**
 * The foot of a Saudi receipt: the QR once the tax invoice is issued, or one
 * plain bilingual line saying where it stands. NEVER the reason — why an
 * invoice is waiting or was not issued is the owner's business, not the
 * customer's, and the till is not sent it.
 */
function ZatcaFooter({ fiscal, zatca }: { fiscal: ReceiptFiscal; zatca: ZatcaBlock }) {
  return (
    <div className="mt-4 border-t border-dashed border-border pt-3 text-center">
      {zatca.state === "issued" && isPngDataUrl(fiscal.qrImageDataUrl) ? (
        <img src={fiscal.qrImageDataUrl} alt="ZATCA tax invoice QR" className="mx-auto h-32 w-32" />
      ) : zatca.state === "not_issued" ? (
        <>
          <p className="text-[10px] text-status-danger-fg" dir="rtl">تعذر إصدار الفاتورة الضريبية — تم إبلاغ المتجر</p>
          <p className="text-[10px] text-status-danger-fg">Tax invoice could not be issued — the store has been notified</p>
        </>
      ) : (
        <ZatcaPendingLines />
      )}
    </div>
  );
}

/** One plain bilingual line: the tax invoice exists server-side or soon will. */
function ZatcaPendingLines() {
  return (
    <>
      <p className="text-[10px] text-muted-foreground" dir="rtl">الفاتورة الضريبية قيد الإصدار — ستصدر تلقائياً</p>
      <p className="text-[10px] text-muted-foreground">Tax invoice pending — it will be issued automatically</p>
    </>
  );
}

type ZatcaTotalsValue = NonNullable<ZatcaBlock["totals"]>;

const TOTAL_LINE = "flex justify-between font-bold text-ink";

/**
 * The tax totals of a Saudi invoice as ONE consistent set, from the signed
 * invoice's own figures: excl. VAT + VAT = total incl. VAT, and — only when it
 * is not zero — a rounding line down to the amount actually due. The last line
 * is the one in bold: the total including VAT, or the amount due when the two
 * differ. Used where the slip has no totals of its own to label (the reprint).
 */
export function ZatcaTotals({ totals }: { totals: ZatcaTotalsValue | null | undefined }) {
  if (!totals) return null;
  const rounded = totals.rounding !== undefined && Number(totals.rounding) !== 0 && Boolean(totals.payable);
  return (
    <div className="flex flex-col gap-1 text-muted-foreground">
      <p className="flex justify-between"><span>الإجمالي غير شامل الضريبة / Total excl. VAT</span><span>{totals.totalExclVat}</span></p>
      <p className="flex justify-between"><span>ضريبة القيمة المضافة / VAT</span><span>{totals.vatTotal}</span></p>
      <p className={rounded ? "flex justify-between" : TOTAL_LINE}>
        <span>الإجمالي شامل الضريبة / Total incl. VAT (SAR)</span><span>{totals.totalWithVat}</span>
      </p>
      {rounded && <p className="flex justify-between"><span>التقريب / Rounding</span><span>{totals.rounding}</span></p>}
      {rounded && <p className={TOTAL_LINE}><span>المبلغ المستحق / Amount due (SAR)</span><span>{totals.payable}</span></p>}
    </div>
  );
}

/**
 * The totals block of a REPRINT slip. The reprint payload carries the sale's
 * total and nothing else, so for every tenant but a Saudi one this is the one
 * `TOTAL` line it always was. A Saudi reprint is still a simplified tax
 * invoice and must state its VAT total, so once the signed invoice's figures
 * are known they are printed INSTEAD — one set, never that set followed by a
 * second, differently-labelled total.
 */
export function ReprintTotals({ total, zatcaTotals }: { total: string | number; zatcaTotals?: ZatcaTotalsValue | null }) {
  if (zatcaTotals) return <ZatcaTotals totals={zatcaTotals} />;
  return (
    <div className="flex justify-between font-bold">
      <span>TOTAL</span>
      <span>{Number(total).toFixed(2)}</span>
    </div>
  );
}

/**
 * The ETA block at the foot of a receipt. Renders nothing at all without a
 * `fiscal` value — the ordinary case for every non-EG tenant, and the country
 * gate's no-behavioural-change guarantee: their receipt is byte-identical to
 * the one this screen printed before ETA existed.
 *
 * ---------------------------------------------------------------------------
 * TWO FAMILIES, TWO FOOTERS, AND THE CONSUMER ONE IS UNTOUCHED.
 *
 * `e_receipt` — everything below the `docType` branch is exactly what it was.
 * THE QR PRINTS AS SOON AS IT EXISTS, at `pending` and not only at `accepted`:
 * ETA e-receipts are post-clearance, so the uuid is self-computed and the QR
 * payload written at sale time while the verdict lands minutes to hours later.
 * The copy handed to the customer must already carry the code, so gating the
 * image on `accepted` would print blank receipts all day and only ever show the
 * QR on a reprint. `rejected` keeps the code visible too and adds a note beside
 * it: the sale stands, and the correction is a dashboard action, not something
 * the cashier can act on with the customer at the counter.
 *
 * `e_invoice` — NEVER A QR, in any state. A tax invoice has no QR to print: ETA
 * assigns the document's identity when it is submitted, so there is nothing to
 * encode at issuance and nothing to encode later either. What the buyer needs is
 * ETA's own document number, which arrives with the 202 — so the footer says
 * "pending" until it holds one and prints it once it does. Rendering a QR here
 * would be inventing a code that does not exist for this document type.
 *
 * The split is on `docType` and not on "is there a QR", because an `e_receipt`
 * in the seconds before its finalization lands has no QR either — reading the
 * family off that absence would print tax-invoice text on a consumer sale.
 *
 * `fetching` — the till's FIRST read of the fiscal record is still in flight
 * (EG tenants only; the caller decides). Without it, a receipt printed in that
 * second would carry no footer at all and look like a non-fiscal sale; with it,
 * the copy says the code is on its way. Ignored once `fiscal` is known.
 */
export function ReceiptFiscalFooter({
  fiscal, fetching = false, taxInvoice = "off",
}: {
  fiscal?: ReceiptFiscal | null;
  fetching?: boolean;
  /** Saudi Arabia: the till's cached ZATCA state. Anything but `off` means this
   *  sale is owed a tax invoice, so the receipt never prints without saying
   *  where it stands — even before (or without) an answer from the server. */
  taxInvoice?: "off" | "issuing" | "paused";
}) {
  if (!fiscal && taxInvoice !== "off") {
    return (
      <div className="mt-4 border-t border-dashed border-border pt-3 text-center">
        <ZatcaPendingLines />
      </div>
    );
  }
  if (!fiscal) {
    if (!fetching) return null;
    return (
      <div className="mt-4 border-t border-dashed border-border pt-3 text-center">
        <p className="text-[10px] text-muted-foreground">Fetching fiscal code…</p>
      </div>
    );
  }

  if (fiscal.zatca) return <ZatcaFooter fiscal={fiscal} zatca={fiscal.zatca} />;
  if (fiscal.docType === "e_invoice") {
    return (
      <div className="mt-4 border-t border-dashed border-border pt-3 text-center">
        {fiscal.status === "accepted" && fiscal.etaLongId ? (
          <p className="mt-1 text-[10px] break-all text-muted-foreground">
            Tax invoice — ETA number: {fiscal.etaLongId}
          </p>
        ) : (
          // Every non-accepted state, and an acceptance ETA has not yet named a
          // number for. The invoice is filed either way; the number is what is
          // still in flight, and saying so is the honest thing to hand over.
          <p className="text-[10px] text-muted-foreground">Tax invoice — pending ETA number</p>
        )}
        {fiscal.status === "rejected" && (
          <p className="mt-1 text-[10px] text-status-danger-fg">Tax invoice rejected — correction pending</p>
        )}
      </div>
    );
  }

  return (
    <div className="mt-4 border-t border-dashed border-border pt-3 text-center">
      {isPngDataUrl(fiscal.qrImageDataUrl) ? (
        <img src={fiscal.qrImageDataUrl} alt="ETA receipt QR" className="mx-auto h-28 w-28" />
      ) : (
        // The row exists but has not been finalized yet — rare, and it resolves
        // on its own; the customer copy simply says so rather than lying.
        <p className="text-[10px] text-muted-foreground">Fiscal receipt pending</p>
      )}
      {fiscal.etaUuid && (
        <p className="mt-1 text-[10px] break-all text-muted-foreground">ETA UUID: {fiscal.etaUuid}</p>
      )}
      {fiscal.status === "rejected" && (
        <p className="mt-1 text-[10px] text-status-danger-fg">Fiscal receipt rejected — correction pending</p>
      )}
    </div>
  );
}

/** The endpoint only ever sends a server-rendered PNG data URL. Anything else
 *  (a remote URL, an SVG, `javascript:`) is not rendered as an image source —
 *  the footer falls back to its pending line instead. */
export function isPngDataUrl(src: string | null | undefined): src is string {
  return typeof src === "string" && src.startsWith("data:image/png;base64,");
}

/** The VAT rate the sale's own figures imply, e.g. `15%` — shown beside the
 *  VAT line of a tax invoice. Empty when it is not a whole percentage. */
function vatPercent(data: Pick<ReceiptData, "total" | "vatAmount">): string {
  const net = data.total - data.vatAmount;
  if (net <= 0) return "";
  const percent = Math.round((data.vatAmount / net) * 100);
  return Math.abs(net * (percent / 100) - data.vatAmount) < 0.02 ? `${percent}%` : "";
}

/** Whether the signed invoice's total with VAT differs from what was paid. */
function zatcaRounding(fiscal: ReceiptFiscal | null | undefined): boolean {
  const rounding = fiscal?.zatca?.totals?.rounding;
  return rounding !== undefined && Number(rounding) !== 0;
}

export type ReceiptTender = { method: string; amount: number };
export type ReceiptData = {
  orderNumber: string;
  lines: CartLine[];
  subtotal: number;
  discountAmount: number;
  serviceChargeAmount: number;
  vatAmount: number;
  total: number;
  tenders: ReceiptTender[];
  changeAmount: number;
  cashierName: string;
  timestamp: string;
  /** False when the server has not confirmed this sale yet — `orderNumber` is
   *  then the till's own short code (SaleReceipt.clientOrderId derived), not a
   *  real order number, so the receipt says so instead of implying it's final. */
  synced: boolean;
};

/**
 * `fiscal` is a prop rather than a field of `ReceiptData` on purpose: the
 * receipt data is a snapshot of the sale, settled the moment it was rung, while
 * the fiscal block arrives afterwards and changes under it. Keeping it separate
 * also keeps this render a pure function of its inputs — the poll lives in the
 * screen that owns the receipt (see `../fiscal/sale-fiscal`), never here.
 */
export function Receipt({
  data,
  fiscal,
  fiscalFetching = false,
  taxInvoice = "off",
  onPrint,
  onNewOrder,
}: {
  data: ReceiptData;
  fiscal?: ReceiptFiscal | null;
  /** EG + the first fiscal read still in flight — see `ReceiptFiscalFooter`. */
  fiscalFetching?: boolean;
  /** Saudi Arabia: the till's cached ZATCA state — see `ReceiptFiscalFooter`. */
  taxInvoice?: "off" | "issuing" | "paused";
  onPrint: () => void;
  onNewOrder: () => void;
}) {
  return (
    <div className="min-h-screen grid place-items-center bg-background px-4 py-6">
      <div className="w-full max-w-sm">
        <div id="receipt" className="rounded-2xl border border-border bg-card p-6 text-ink font-mono text-sm">
          <div className="text-center">
            <h1 className="text-base font-bold tracking-wider">SERVEOS POS</h1>
            <p className="text-xs text-muted-foreground mt-1">Walk-in · Pickup</p>
            {fiscal?.zatca && <ZatcaInvoiceHeader zatca={fiscal.zatca} />}
          </div>
          <div className="my-3 border-t border-dashed border-border" />
          <div className="flex justify-between text-xs text-muted-foreground">
            <span>{new Date(data.timestamp).toLocaleString()}</span>
            <span>Order #{data.orderNumber}</span>
          </div>
          {!data.synced && (
            <p className="mt-1 text-center text-xs uppercase tracking-wider text-status-pending-fg">
              Pending sync — order number is provisional
            </p>
          )}
          <div className="my-3 border-t border-dashed border-border" />
          <ul className="flex flex-col gap-1.5">
            {data.lines.map((l, i) => (
              <li key={i} className="flex justify-between">
                <span className="truncate pr-2">
                  {l.quantity}× {l.name}
                </span>
                <span>{(l.unitPrice * l.quantity).toFixed(2)}</span>
              </li>
            ))}
          </ul>
          <div className="my-3 border-t border-dashed border-border" />
          <div className="flex flex-col gap-1">
            <div className="flex justify-between text-muted-foreground">
              <span>Subtotal</span>
              <span>{data.subtotal.toFixed(2)}</span>
            </div>
            {data.discountAmount > 0 && (
              <div className="flex justify-between">
                <span>Discount</span>
                <span>−{data.discountAmount.toFixed(2)}</span>
              </div>
            )}
            {data.serviceChargeAmount > 0 && (
              <div className="flex justify-between text-muted-foreground">
                <span>Service charge</span>
                <span>{data.serviceChargeAmount.toFixed(2)}</span>
              </div>
            )}
            {fiscal?.zatca && (
              <div className="flex justify-between text-muted-foreground">
                <span>الإجمالي غير شامل الضريبة / Total excl. VAT</span>
                <span>{fiscal.zatca.totals?.totalExclVat ?? (data.total - data.vatAmount).toFixed(2)}</span>
              </div>
            )}
            {data.vatAmount > 0 && (
              <div className="flex justify-between text-muted-foreground">
                <span>{fiscal?.zatca ? `ضريبة القيمة المضافة / VAT ${vatPercent(data)}` : "VAT"}</span>
                <span>{fiscal?.zatca?.totals?.vatTotal ?? data.vatAmount.toFixed(2)}</span>
              </div>
            )}
          </div>
          <div className="my-3 border-t border-dashed border-border" />
          {/* ONE CONSISTENT SET. Where the signed invoice's total with VAT is not
              what was paid (a one-halala rounding amount), the receipt shows the
              invoice total, the rounding, and the amount due — never a total
              that the lines above it do not add up to. */}
          {zatcaRounding(fiscal) ? (
            <>
              <div className="flex justify-between">
                <span>الإجمالي شامل الضريبة / Total incl. VAT (SAR)</span>
                <span>{fiscal!.zatca!.totals!.totalWithVat}</span>
              </div>
              <div className="flex justify-between text-muted-foreground">
                <span>التقريب / Rounding</span>
                <span>{fiscal!.zatca!.totals!.rounding}</span>
              </div>
              <div className="flex justify-between font-bold">
                <span>المبلغ المستحق / Amount due (SAR)</span>
                <span>{data.total.toFixed(2)}</span>
              </div>
            </>
          ) : (
            <div className="flex justify-between font-bold">
              <span>{fiscal?.zatca ? "الإجمالي شامل الضريبة / Total incl. VAT (SAR)" : "TOTAL"}</span>
              <span>{data.total.toFixed(2)}</span>
            </div>
          )}
          <div className="mt-3 flex flex-col gap-1">
            {data.tenders.map((t, i) => (
              <div key={i} className="flex justify-between uppercase tracking-wider">
                <span>PAID — {t.method}</span>
                <span>{t.amount.toFixed(2)}</span>
              </div>
            ))}
            {data.changeAmount > 0 && (
              <div className="flex justify-between font-bold uppercase tracking-wider">
                <span>CHANGE</span>
                <span>{data.changeAmount.toFixed(2)}</span>
              </div>
            )}
          </div>
          <div className="mt-4 text-center text-xs text-muted-foreground">Cashier: {data.cashierName}</div>
          <div className="mt-1 text-center text-xs text-muted-foreground">Thank you!</div>
          {/* Inside #receipt so the print stylesheet's `#receipt *` rule keeps
              the QR visible on the customer copy. */}
          <ReceiptFiscalFooter fiscal={fiscal} fetching={fiscalFetching} taxInvoice={taxInvoice} />
        </div>

        {taxInvoice === "paused" && (
          <p className="no-print mt-3 rounded-xl border border-status-pending-fg/40 px-3 py-2 text-center text-xs text-status-pending-fg">
            Tax invoices are paused for this store — the owner has been notified. You can keep selling: each receipt says
            its tax invoice is pending, and the invoice is issued automatically once the problem is fixed.
          </p>
        )}
        <div className="no-print mt-4 flex gap-2">
          <button
            onClick={onPrint}
            className="flex-1 rounded-xl bg-primary px-4 py-3 font-semibold text-primary-foreground"
          >
            Print
          </button>
          <button
            onClick={onNewOrder}
            className="flex-1 rounded-xl border border-border bg-card px-4 py-3 font-semibold text-ink"
          >
            New order
          </button>
        </div>
      </div>
    </div>
  );
}
