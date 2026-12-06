import { describe, it, expect } from "vitest";
import type { ZatcaSaleFiscal } from "@/server/fiscal/zatca/read-model";
import { orderSummaryVat, orderZatcaView } from "./order-zatca";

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
    totals: state === "issued" ? { totalExclVat: "117.39", vatTotal: "17.61", totalWithVat: "135.00", rounding: "0.00", payable: "135.00" } : null,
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
      totals: { totalExclVat: "117.39", vatTotal: "17.61", totalWithVat: "135.00", rounding: null, payable: "135.00" },
      qrImageDataUrl: QR,
    });
  });

  it("keeps the rounding amount when the invoice total and the amount paid differ by it", () => {
    const view = orderZatcaView(fiscal("issued", { totals: { totalExclVat: "1.50", vatTotal: "0.23", totalWithVat: "1.73", rounding: "-0.01", payable: "1.72" } }));
    expect(view?.kind === "issued" && view.totals).toEqual({ totalExclVat: "1.50", vatTotal: "0.23", totalWithVat: "1.73", rounding: "-0.01", payable: "1.72" });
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

describe("orderSummaryVat — one VAT figure on the page, never two that disagree", () => {
  const issued = (vatTotal: string, over: Record<string, string> = {}) => orderZatcaView(fiscal("issued", {
    totals: { totalExclVat: "100.00", vatTotal, totalWithVat: "115.00", rounding: "0.00", payable: "115.00", ...over },
  }));

  it("shows the order's own VAT line when no tax invoice figures are on the page", () => {
    expect(orderSummaryVat(null, "15.00")).toBe("order");
    expect(orderSummaryVat(orderZatcaView(fiscal("pending")), "15.00")).toBe("order");
    expect(orderSummaryVat(orderZatcaView(fiscal("not_issued")), "15.00")).toBe("order");
    expect(orderSummaryVat(orderZatcaView(fiscal("issued", { totals: null })), "15.00")).toBe("order");
  });

  it("keeps it when the invoice states the same VAT — the usual sale", () => {
    expect(orderSummaryVat(issued("15.00"), "15.00")).toBe("order");
    // Postgres hands `numeric` back unpadded.
    expect(orderSummaryVat(issued("15.00"), "15")).toBe("order");
  });

  it("points at the invoice instead when the invoice states more VAT — a delivery fee with VAT inside it", () => {
    // 100.00 + 15% + a 10.00 fee: the order records 15.00 of VAT, the invoice 16.30.
    expect(orderSummaryVat(issued("16.30", { totalExclVat: "108.70", totalWithVat: "125.00", payable: "125.00" }), "15.00")).toBe("invoice");
  });

  it("points at the invoice when they differ by a rounding cent", () => {
    expect(orderSummaryVat(issued("0.23", { totalExclVat: "1.50", totalWithVat: "1.73", rounding: "-0.01", payable: "1.72" }), "0.22")).toBe("invoice");
  });
});
