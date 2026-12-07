import type { OrderWithItems } from "@/server/ordering/schema";
import {
  PRINT_COPY, PAYMENT_METHOD_LABEL, PAYMENT_STATUS_LABEL, FISCAL_DOC_LABEL, FISCAL_STATUS_LABEL,
  type PrintCopy, type PrintLocale,
} from "./print-copy";

/**
 * Everything a printed invoice or packing slip shows, already in the store's
 * language. Built from the order row and its items ONLY — this function is not
 * given staff notes, so a print page cannot show one (see `order_notes`).
 */

export type PrintSeller = {
  name: string; branchName: string; branchAddress: string | null; branchPhone: string | null;
  currency: string; timezone: string;
};

/** The fiscal facts a printed invoice carries (a subset of `SaleFiscalStatus`). */
export type PrintFiscal = {
  docType: string; status: string; etaUuid: string | null; etaLongId: string | null; qrImageDataUrl: string | null;
};

export type PrintModel = {
  locale: PrintLocale;
  dir: "ltr" | "rtl";
  copy: PrintCopy;
  seller: PrintSeller;
  orderNumber: number;
  placedAt: string;
  scheduledFor: string | null;
  customerName: string;
  customerPhone: string;
  fulfilment: string;
  isDelivery: boolean;
  deliveryArea: string | null;
  deliveryAddress: string | null;
  customerNote: string | null;
  lines: { id: string; name: string; detail: string | null; quantity: number; unitPrice: string; lineTotal: string }[];
  itemCount: number;
  money: {
    subtotal: string; discount: string | null; serviceCharge: string | null;
    vat: string | null; vatLabel: string; deliveryFee: string | null; total: string; currency: string;
  };
  payment: string;
  fiscal: (PrintFiscal & { docTypeLabel: string; statusLabel: string }) | null;
};

const fmt = (n: number) => n.toFixed(2);

export function buildPrintModel(
  order: OrderWithItems, seller: PrintSeller, fiscal: PrintFiscal | null, locale: PrintLocale,
): PrintModel {
  const copy = PRINT_COPY[locale];
  const ar = locale === "ar";
  const when = (d: Date) => new Intl.DateTimeFormat(ar ? "ar-EG" : "en-GB", {
    timeZone: seller.timezone, dateStyle: "medium", timeStyle: "short",
    // Western digits in both languages: an order number and a time are read
    // out over the phone and typed into search, and the dashboard uses them.
    numberingSystem: "latn",
  }).format(d);

  const lines = [...order.items]
    .sort((a, b) => a.nameEn.localeCompare(b.nameEn) || a.id.localeCompare(b.id))
    .map((i) => {
      const variant = ar ? i.variantNameAr : i.variantNameEn;
      const modifiers = i.selectedModifiers.map((m) => (ar ? m.optionNameAr : m.optionNameEn));
      const dims = i.dimensions
        ? [i.dimensions.lengthMm, i.dimensions.widthMm, i.dimensions.thicknessMm].filter((n) => n != null).join(" × ") + " mm"
        : null;
      const gross = Number(i.lineTotal) + Number(i.discountAmount);
      return {
        id: i.id,
        name: ar ? i.nameAr : i.nameEn,
        detail: [variant, ...modifiers, dims].filter(Boolean).join(" · ") || null,
        quantity: i.quantity,
        unitPrice: fmt(gross / i.quantity),
        lineTotal: fmt(Number(i.lineTotal)),
      };
    });

  const itemsTotal = order.items.reduce((s, i) => s + Number(i.lineTotal), 0);
  const discount = Number(order.discountAmount);
  const service = Number(order.serviceChargeAmount ?? 0);
  const vat = Number(order.vatAmount);
  const fee = Number(order.deliveryFee);
  const total = Number(order.total);
  // The order row stores the VAT rate but not whether prices included it. If
  // the parts add up to the total WITHOUT the VAT, it was already in the prices.
  const vatIncluded = vat > 0 && Math.abs(Number(order.subtotal) + service + fee - total) < 0.005;
  const rate = Number(order.vatRateSnapshot);
  const vatLabel = `${copy.vat}${rate > 0 ? ` (${rate % 1 === 0 ? rate.toFixed(0) : rate}%)` : ""}${vatIncluded ? ` — ${copy.vatIncluded}` : ""}`;

  const isDelivery = order.fulfillmentType === "delivery";
  return {
    locale, dir: ar ? "rtl" : "ltr", copy, seller,
    orderNumber: order.orderNumber,
    placedAt: when(order.placedAt),
    scheduledFor: order.scheduledFor ? when(order.scheduledFor) : null,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    fulfilment: isDelivery ? copy.delivery : copy.pickup,
    isDelivery,
    deliveryArea: isDelivery ? order.deliveryAreaNameSnapshot : null,
    deliveryAddress: isDelivery ? order.deliveryAddressText : null,
    customerNote: order.notes,
    lines,
    itemCount: order.items.reduce((s, i) => s + i.quantity, 0),
    money: {
      subtotal: fmt(itemsTotal),
      discount: discount > 0 ? fmt(discount) : null,
      serviceCharge: service > 0 ? fmt(service) : null,
      vat: vat > 0 ? fmt(vat) : null,
      vatLabel,
      deliveryFee: isDelivery ? fmt(fee) : null,
      total: fmt(total),
      currency: seller.currency,
    },
    payment: `${PAYMENT_METHOD_LABEL[locale][order.paymentMethod] ?? order.paymentMethod} · ${PAYMENT_STATUS_LABEL[locale][order.paymentStatus] ?? order.paymentStatus}`,
    fiscal: fiscal && {
      ...fiscal,
      docTypeLabel: FISCAL_DOC_LABEL[locale][fiscal.docType] ?? fiscal.docType,
      statusLabel: FISCAL_STATUS_LABEL[locale][fiscal.status] ?? fiscal.status,
    },
  };
}
