import type { ZatcaInvoiceData } from "../ubl";
import { GENESIS_PREVIOUS_INVOICE_HASH } from "../chain";

/** The content of ZATCA's official simplified invoice, as builder input. */
export const OFFICIAL_SIMPLIFIED: ZatcaInvoiceData = {
  profile: "simplified",
  documentType: "invoice",
  invoiceNumber: "SME00010",
  uuid: "8e6000cf-1a98-4174-b3e7-b5d5954bc10d",
  issueDate: "2025-06-02",
  issueTime: "17:41:08",
  icv: 10,
  previousInvoiceHash: GENESIS_PREVIOUS_INVOICE_HASH,
  seller: {
    otherId: { scheme: "CRN", value: "1010010000" },
    address: {
      street: "الامير سلطان | Prince Sultan", buildingNumber: "2322", district: "المربع | Al-Murabba",
      city: "الرياض | Riyadh", postalCode: "23333", countryCode: "SA",
    },
    vatNumber: "399999999900003",
    name: "شركة توريد التكنولوجيا بأقصى سرعة المحدودة | Maximum Speed Tech Supply LTD",
  },
  buyer: {
    address: {
      street: "صلاح الدين | Salah Al-Din", buildingNumber: "1111", district: "المروج | Al-Murooj",
      city: "الرياض | Riyadh", postalCode: "12222", countryCode: "SA",
    },
    vatNumber: "399999999800003",
    name: "شركة نماذج فاتورة المحدودة | Fatoora Samples LTD",
  },
  paymentMeansCode: "10",
  vatTotal: "30.15",
  taxSubtotals: [{ taxableAmount: "201.00", taxAmount: "30.15", category: "S", percent: "15.00" }],
  totals: { lineExtension: "201.00", taxExclusive: "201.00", taxInclusive: "231.15", payable: "231.15" },
  lines: [
    { id: "1", name: "كتاب", quantity: "33.000000", unitCode: "PCE", unitPrice: "3.00", lineNet: "99.00",
      vatAmount: "14.85", lineWithVat: "113.85", category: "S", percent: "15.00" },
    { id: "2", name: "قلم", quantity: "3.000000", unitCode: "PCE", unitPrice: "34.00", lineNet: "102.00",
      vatAmount: "15.30", lineWithVat: "117.30", category: "S", percent: "15.00" },
  ],
};
