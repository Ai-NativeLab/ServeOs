import type { ZatcaSaleFiscal } from "@/server/fiscal/zatca/read-model";

/**
 * What the customer's order page shows of a Saudi (ZATCA) tax invoice.
 *
 * The audience is "whoever holds the link", so this is the strictest surface:
 * the seller's tax identity, the invoice number and time, the invoice's own
 * totals and the QR — and, when there is no invoice yet, only THAT there is
 * none. Never why: the cause is the store's to deal with, and the server does
 * not send it here in the first place (`getZatcaSaleFiscal`).
 */
type SellerView = { nameAr: string; nameEn: string | null; vatNumber: string; addressLine: string };

export type OrderZatcaView =
  | {
      kind: "issued";
      seller: SellerView;
      invoiceNumber: string;
      /** `YYYY-MM-DD hh:mm:ss`, Saudi time. */
      issuedAt: string;
      /**
       * The invoice's own figures as ONE consistent set: excl. VAT + VAT = total
       * with VAT; plus `rounding` (null when zero) = `payable`, what was paid.
       */
      totals: { totalExclVat: string; vatTotal: string; totalWithVat: string; rounding: string | null; payable: string } | null;
      qrImageDataUrl: string;
    }
  | { kind: "pending"; seller: SellerView }
  | { kind: "not_issued"; seller: SellerView };

/** Saudi Arabia is UTC+3 all year; a tax invoice states its issue time in Saudi time. */
function saudiDateTime(iso: string): string {
  const at = new Date(new Date(iso).getTime() + 3 * 60 * 60 * 1000).toISOString();
  return `${at.slice(0, 10)} ${at.slice(11, 19)}`;
}

const isPngDataUrl = (src: string | null): src is string => typeof src === "string" && src.startsWith("data:image/png;base64,");

export function orderZatcaView(fiscal: ZatcaSaleFiscal | null): OrderZatcaView | null {
  if (!fiscal) return null;
  const { zatca } = fiscal;
  const address = zatca.seller.address;
  const seller: SellerView = {
    nameAr: zatca.seller.nameAr, nameEn: zatca.seller.nameEn, vatNumber: zatca.seller.vatNumber,
    addressLine: `${address.buildingNumber} ${address.street}${address.additionalStreet ? `، ${address.additionalStreet}` : ""}، ${address.district}، ${address.city} ${address.postalCode}`,
  };
  if (zatca.state === "not_issued") return { kind: "not_issued", seller };
  if (zatca.state === "issued" && zatca.invoiceNumber && zatca.issuedAt && isPngDataUrl(fiscal.qrImageDataUrl)) {
    return {
      kind: "issued", seller, invoiceNumber: zatca.invoiceNumber, issuedAt: saudiDateTime(zatca.issuedAt),
      totals: zatca.totals && { ...zatca.totals, rounding: Number(zatca.totals.rounding) === 0 ? null : zatca.totals.rounding },
      qrImageDataUrl: fiscal.qrImageDataUrl,
    };
  }
  return { kind: "pending", seller };
}

/**
 * Which VAT the order SUMMARY shows, so the page never carries two VAT figures
 * that disagree.
 *
 * `orders.vat_amount` and the tax invoice's VAT are two different things by
 * design (spec §4.6): the order's figure is ServeOS's own VAT base and leaves
 * out the VAT inside a delivery fee; the invoice's is what was declared to
 * ZATCA and is the customer's tax figure. They are equal for an ordinary sale
 * and differ for a delivery order, or by a cent where a rounding amount is used.
 *
 *   order    no invoice figures on the page, or they agree — the summary shows
 *            its own VAT line as it always has (and still adds up);
 *   invoice  they differ — the summary shows no amount and points at the tax
 *            invoice below, which is the one that counts.
 */
export function orderSummaryVat(view: OrderZatcaView | null, orderVatAmount: string): "order" | "invoice" {
  if (view?.kind !== "issued" || !view.totals) return "order";
  const cents = (value: string) => Math.round(Number(value) * 100);
  return cents(view.totals.vatTotal) === cents(orderVatAmount) ? "order" : "invoice";
}
