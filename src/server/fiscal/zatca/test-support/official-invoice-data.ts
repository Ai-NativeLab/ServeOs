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
  note: { text: "ABC", languageId: "ar" },
  paymentMeansCode: "10",
  // The sample states its zero discount's tax category twice; reproduced as written.
  allowances: [{
    reason: "discount", amount: "0.00",
    taxCategories: [{ category: "S", percent: "15" }, { category: "S", percent: "15" }],
  }],
  vatTotal: "30.15",
  taxSubtotals: [{ taxableAmount: "201.00", taxAmount: "30.15", category: "S", percent: "15.00" }],
  totals: {
    lineExtension: "201.00", taxExclusive: "201.00", taxInclusive: "231.15", allowanceTotal: "0.00", prepaid: "0.00",
    payable: "231.15",
  },
  lines: [
    { id: "1", name: "كتاب", quantity: "33.000000", unitCode: "PCE", unitPrice: "3.00", lineNet: "99.00",
      vatAmount: "14.85", lineWithVat: "113.85", category: "S", percent: "15.00" },
    { id: "2", name: "قلم", quantity: "3.000000", unitCode: "PCE", unitPrice: "34.00", lineNet: "102.00",
      vatAmount: "15.30", lineWithVat: "117.30", category: "S", percent: "15.00" },
  ],
};

/**
 * The content of ZATCA's official CREDIT NOTE — the `clearedInvoice` of the
 * clearance API's HTTP 202 example: a standard (B2B) credit note, type code 381
 * on an `Invoice` root, amounts positive. Its figures are written exactly as the
 * sample writes them, inconsistencies included (`0.6` beside `0.60`).
 */
export const OFFICIAL_CREDIT_NOTE: ZatcaInvoiceData = {
  profile: "standard",
  documentType: "credit_note",
  invoiceNumber: "SME00015",
  uuid: "322efd74-5b1b-41e0-843c-1d13bec4475e",
  issueDate: "2022-09-05",
  issueTime: "16:50:40",
  icv: 15,
  previousInvoiceHash: GENESIS_PREVIOUS_INVOICE_HASH,
  billingReference: "SME00002",
  noteReason: "CANCELLATION_OR_TERMINATION",
  seller: { ...OFFICIAL_SIMPLIFIED.seller, vatNumber: "310094010300003" },
  buyer: OFFICIAL_SIMPLIFIED.buyer,
  deliveryDate: "2022-09-05",
  paymentMeansCode: "10",
  allowances: [{ reason: "discount", amount: "0.00", taxCategories: [{ category: "S", percent: "15" }] }],
  vatTotal: "0.6",
  taxSubtotals: [{ taxableAmount: "4.00", taxAmount: "0.60", category: "S", percent: "15.00" }],
  totals: {
    lineExtension: "4.00", taxExclusive: "4.00", taxInclusive: "4.60", allowanceTotal: "0.00", prepaid: "0.00",
    payable: "4.60",
  },
  lines: [{
    id: "1", name: "قلم", quantity: "2.000000", unitCode: "PCE", unitPrice: "2.00", lineNet: "4.00",
    vatAmount: "0.20", lineWithVat: "4.60", category: "S", percent: "15.00",
    priceAllowance: { isCharge: true, reason: "discount", amount: "0.00" },
  }],
};
