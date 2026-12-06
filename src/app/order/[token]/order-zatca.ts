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
      totals: { totalExclVat: string; vatTotal: string; totalWithVat: string } | null;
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
      totals: zatca.totals, qrImageDataUrl: fiscal.qrImageDataUrl,
    };
  }
  return { kind: "pending", seller };
}
