import { describe, it, expect } from "vitest";
import type { ZatcaSaleFiscal } from "@/server/fiscal/zatca/read-model";
import { orderZatcaView } from "./order-zatca";

const SELLER = {
  nameAr: "مطعم الاختبار", nameEn: "Test Diner", vatNumber: "399999999900003",
  address: { street: "الأمير سلطان", buildingNumber: "2322", district: "المربع", city: "الرياض", postalCode: "23333" },
};
const QR = "data:image/png;base64,iVBORw0KGgo";

const fiscal = (state: "issued" | "pending" | "not_issued", over: Partial<ZatcaSaleFiscal["zatca"]> = {}): ZatcaSaleFiscal => ({
  docType: "e_receipt", status: state === "issued" ? "accepted" : state === "pending" ? "pending" : "failed",
  etaUuid: null, etaLongId: null,
  qrPayload: state === "issued" ? "tlv" : null, qrImageDataUrl: state === "issued" ? QR : null,
  zatca: {
    state, seller: SELLER,
    invoiceNumber: state === "issued" ? "1042" : null,
    issuedAt: state === "issued" ? "2026-12-06T21:30:15.000Z" : null,
    totals: state === "issued" ? { totalExclVat: "117.39", vatTotal: "17.61", totalWithVat: "135.00" } : null,
    ...over,
  },
});

describe("orderZatcaView — the tax invoice block on the customer's order page", () => {
  it("is absent for a tenant that does not issue ZATCA invoices", () => {
    expect(orderZatcaView(null)).toBeNull();
  });

  it("shows an issued invoice: seller identity, number, Saudi issue time, the invoice's own totals, the QR", () => {
    expect(orderZatcaView(fiscal("issued"))).toEqual({
      kind: "issued",
      seller: { nameAr: "مطعم الاختبار", nameEn: "Test Diner", vatNumber: "399999999900003", addressLine: "2322 الأمير سلطان، المربع، الرياض 23333" },
      invoiceNumber: "1042",
      // 21:30:15 UTC on the 6th is 00:30:15 on the 7th in Riyadh.
      issuedAt: "2026-12-07 00:30:15",
      totals: { totalExclVat: "117.39", vatTotal: "17.61", totalWithVat: "135.00" },
      qrImageDataUrl: QR,
    });
  });

  it("says pending, with the seller identity and nothing else", () => {
    expect(orderZatcaView(fiscal("pending"))).toEqual({ kind: "pending", seller: expect.objectContaining({ vatNumber: "399999999900003" }) });
  });

  it("says not issued, with no reason", () => {
    const view = orderZatcaView(fiscal("not_issued"));
    expect(view).toEqual({ kind: "not_issued", seller: expect.any(Object) });
    expect(JSON.stringify(view)).not.toMatch(/problem|error|zatca-/i);
  });

  it("treats an issued invoice with no usable QR image as still pending rather than showing a broken one", () => {
    expect(orderZatcaView({ ...fiscal("issued"), qrImageDataUrl: null })?.kind).toBe("pending");
    expect(orderZatcaView({ ...fiscal("issued"), qrImageDataUrl: "javascript:alert(1)" })?.kind).toBe("pending");
  });

  it("includes an additional street line in the address when there is one", () => {
    const view = orderZatcaView(fiscal("pending", { seller: { ...SELLER, address: { ...SELLER.address, additionalStreet: "طريق الملك" } } }));
    expect(view?.seller.addressLine).toBe("2322 الأمير سلطان، طريق الملك، المربع، الرياض 23333");
  });
});
