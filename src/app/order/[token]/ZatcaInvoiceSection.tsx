import { formatMoney } from "@/lib/money";
import type { OrderZatcaView } from "./order-zatca";

/**
 * The Saudi simplified tax invoice block on the order page, Arabic and English
 * side by side (the page itself is not localised, and a tax invoice's seller
 * content must be available in Arabic).
 */
export function ZatcaInvoiceSection({ view, currency }: { view: OrderZatcaView; currency: string }) {
  const { seller } = view;
  return (
    <section className="card-lift mt-4 rounded-2xl border border-border bg-card p-5 text-sm">
      <div className="text-center">
        <p className="font-display font-bold text-ink" dir="rtl" lang="ar">فاتورة ضريبية مبسطة</p>
        <p className="eyebrow text-muted-foreground">Simplified Tax Invoice</p>
      </div>
      <div className="mt-3 text-center text-ink">
        <p dir="rtl" lang="ar">{seller.nameAr}</p>
        {seller.nameEn && <p>{seller.nameEn}</p>}
        <p className="mt-1 text-muted-foreground">
          <span dir="rtl" lang="ar">الرقم الضريبي</span> / VAT No.: <span className="font-mono">{seller.vatNumber}</span>
        </p>
        <p className="text-muted-foreground" dir="rtl" lang="ar">{seller.addressLine}</p>
      </div>

      {view.kind === "issued" && (
        <>
          <dl className="mt-3 space-y-1.5 border-t border-border pt-3 text-muted-foreground">
            <div className="flex justify-between gap-3">
              <dt><span dir="rtl" lang="ar">رقم الفاتورة</span> / Invoice No.</dt><dd className="font-mono text-ink">{view.invoiceNumber}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt><span dir="rtl" lang="ar">تاريخ الإصدار</span> / Issued</dt><dd className="font-mono text-ink">{view.issuedAt}</dd>
            </div>
            {view.totals && (
              <>
                <div className="flex justify-between gap-3">
                  <dt><span dir="rtl" lang="ar">الإجمالي غير شامل الضريبة</span> / Total excl. VAT</dt>
                  <dd className="font-mono text-ink">{formatMoney(Number(view.totals.totalExclVat), currency)}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt><span dir="rtl" lang="ar">ضريبة القيمة المضافة</span> / VAT</dt>
                  <dd className="font-mono text-ink">{formatMoney(Number(view.totals.vatTotal), currency)}</dd>
                </div>
                <div className={`flex justify-between gap-3 ${view.totals.rounding ? "" : "font-bold text-ink"}`}>
                  <dt><span dir="rtl" lang="ar">الإجمالي شامل الضريبة</span> / Total incl. VAT</dt>
                  <dd className="font-mono text-ink">{formatMoney(Number(view.totals.totalWithVat), currency)}</dd>
                </div>
                {view.totals.rounding && (
                  <>
                    <div className="flex justify-between gap-3">
                      <dt><span dir="rtl" lang="ar">التقريب</span> / Rounding</dt>
                      <dd className="font-mono text-ink">{formatMoney(Number(view.totals.rounding), currency)}</dd>
                    </div>
                    <div className="flex justify-between gap-3 font-bold text-ink">
                      <dt><span dir="rtl" lang="ar">المبلغ المستحق</span> / Amount due</dt>
                      <dd className="font-mono">{formatMoney(Number(view.totals.payable), currency)}</dd>
                    </div>
                  </>
                )}
              </>
            )}
          </dl>
          {/* A data URL rendered on the server from the signed invoice's QR payload. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={view.qrImageDataUrl} alt="ZATCA tax invoice QR code" width={160} height={160} className="mx-auto mt-4 size-40" />
        </>
      )}
      {view.kind === "pending" && (
        <div className="mt-3 border-t border-border pt-3 text-center text-muted-foreground">
          <p dir="rtl" lang="ar">الفاتورة الضريبية قيد الإصدار — ستظهر هنا تلقائياً</p>
          <p>Your tax invoice is being issued — it will appear here automatically.</p>
        </div>
      )}
      {view.kind === "not_issued" && (
        <div className="mt-3 border-t border-border pt-3 text-center text-muted-foreground">
          <p dir="rtl" lang="ar">تعذر إصدار الفاتورة الضريبية — تم إبلاغ المتجر</p>
          <p>Your tax invoice could not be issued. The store has been notified — please contact them for it.</p>
        </div>
      )}
    </section>
  );
}
