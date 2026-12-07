/**
 * The words on a printed invoice and packing slip, in English and Arabic.
 *
 * LOCAL ON PURPOSE (G7): the storefront's dictionaries are not on this branch,
 * so these documents carry their own. When the shared dictionaries land, this
 * file is the one thing to fold into them — every string a print page shows
 * comes from here, none is inlined in a component.
 */
export type PrintLocale = "en" | "ar";

/** A tenant's `default_locale` is free text; anything that is not Arabic prints in English. */
export function printLocale(defaultLocale: string | null | undefined): PrintLocale {
  return defaultLocale?.toLowerCase().startsWith("ar") ? "ar" : "en";
}

const en = {
  invoice: "Invoice",
  packingSlip: "Packing slip",
  order: "Order",
  date: "Date",
  customer: "Customer",
  phone: "Phone",
  fulfilment: "Fulfilment",
  pickup: "Pickup",
  delivery: "Delivery",
  deliveryArea: "Delivery area",
  address: "Address",
  scheduledFor: "Scheduled for",
  item: "Item",
  quantity: "Qty",
  unitPrice: "Unit price",
  amount: "Amount",
  subtotal: "Subtotal",
  discount: "Discount",
  serviceCharge: "Service charge",
  vat: "VAT",
  vatIncluded: "included in prices",
  deliveryFee: "Delivery",
  total: "Total",
  payment: "Payment",
  customerNote: "Customer's note",
  packed: "Packed",
  itemsToPack: "Items to pack",
  taxDocument: "Tax document",
  documentType: "Type",
  documentStatus: "Status",
  uuid: "UUID",
  longId: "Long ID",
  scanToVerify: "Scan to verify with the tax authority",
  print: "Print",
  back: "Back to order",
};

const ar: typeof en = {
  invoice: "فاتورة",
  packingSlip: "قائمة التجهيز",
  order: "طلب",
  date: "التاريخ",
  customer: "العميل",
  phone: "الهاتف",
  fulfilment: "طريقة الاستلام",
  pickup: "استلام من الفرع",
  delivery: "توصيل",
  deliveryArea: "منطقة التوصيل",
  address: "العنوان",
  scheduledFor: "موعد الطلب",
  item: "الصنف",
  quantity: "الكمية",
  unitPrice: "سعر الوحدة",
  amount: "المبلغ",
  subtotal: "المجموع الفرعي",
  discount: "الخصم",
  serviceCharge: "رسوم الخدمة",
  vat: "ضريبة القيمة المضافة",
  vatIncluded: "مشمولة في الأسعار",
  deliveryFee: "رسوم التوصيل",
  total: "الإجمالي",
  payment: "الدفع",
  customerNote: "ملاحظة العميل",
  packed: "تم التجهيز",
  itemsToPack: "عدد الأصناف للتجهيز",
  taxDocument: "المستند الضريبي",
  documentType: "النوع",
  documentStatus: "الحالة",
  uuid: "الرقم التعريفي (UUID)",
  longId: "المعرّف الطويل",
  scanToVerify: "امسح الرمز للتحقق لدى مصلحة الضرائب",
  print: "طباعة",
  back: "العودة إلى الطلب",
};

export type PrintCopy = typeof en;
export const PRINT_COPY: Record<PrintLocale, PrintCopy> = { en, ar };

type Labels = Record<PrintLocale, Record<string, string>>;

export const PAYMENT_METHOD_LABEL: Labels = {
  en: { cash: "Cash", instapay: "InstaPay", vodafone_cash: "Vodafone Cash", mobile_wallet: "Mobile wallet" },
  ar: { cash: "نقدي", instapay: "إنستاباي", vodafone_cash: "فودافون كاش", mobile_wallet: "محفظة إلكترونية" },
};

export const PAYMENT_STATUS_LABEL: Labels = {
  en: {
    unpaid: "Unpaid", pending_verification: "Payment unverified", partially_paid: "Partially paid", paid: "Paid",
    refunded: "Refunded", partially_refunded: "Partially refunded",
  },
  ar: {
    unpaid: "غير مدفوع", pending_verification: "الدفع قيد التحقق", partially_paid: "مدفوع جزئياً", paid: "مدفوع",
    refunded: "مُسترد", partially_refunded: "مُسترد جزئياً",
  },
};

export const FISCAL_DOC_LABEL: Labels = {
  en: { e_receipt: "E-receipt", e_invoice: "E-invoice", credit_note: "Credit note", return_receipt: "Return receipt" },
  ar: { e_receipt: "إيصال إلكتروني", e_invoice: "فاتورة إلكترونية", credit_note: "إشعار دائن", return_receipt: "إيصال مرتجع" },
};

export const FISCAL_STATUS_LABEL: Labels = {
  en: { pending: "Pending", submitted: "Submitted", accepted: "Accepted", rejected: "Rejected", failed: "Failed" },
  ar: { pending: "قيد الإرسال", submitted: "تم الإرسال", accepted: "مقبول", rejected: "مرفوض", failed: "فشل الإرسال" },
};
