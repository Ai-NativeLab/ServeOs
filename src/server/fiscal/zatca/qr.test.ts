import { describe, it, expect } from "vitest";
import { decodeQr, encodeQr, QrEncodingError } from "./qr";
import { officialQr } from "./test-support/official-samples";

describe("ZATCA QR (TLV)", () => {
  it("decodes the official simplified-invoice QR into its nine tags", () => {
    const fields = decodeQr(officialQr("reporting-request-simplified-invoice.xml"));
    expect(fields.sellerName).toBe("شركة توريد التكنولوجيا بأقصى سرعة المحدودة | Maximum Speed Tech Supply LTD");
    expect(fields.vatNumber).toBe("399999999900003");
    expect(fields.timestamp).toBe("2025-06-02T17:41:08");
    expect(fields.totalWithVat).toBe("231.15");
    expect(fields.vatTotal).toBe("30.15");
    expect(fields.invoiceHash).toBe("vLGQoYNoM3tf1XAxKpoNTSz/8pkdidXy47HWh0VQmu8=");
    expect(fields.signature).toBe("MEQCIFiRf9banfeZXEf8CY4MTf1mRcQlmzA1Zht0Ak5Guy1mAiBoLXid61KAENoGhwv2fhyKr350M0mWXiNRNLAG9eaEUA==");
    expect(fields.publicKey?.length).toBe(88);
    expect(fields.certificateSignature?.length).toBe(71);
  });

  it.each([
    "reporting-request-simplified-invoice.xml",
    "clearance-request-standard-invoice.xml",
    "clearance-response-200-cleared.xml",
    "clearance-response-202-cleared-with-warnings.xml",
    "clearance-response-208-previously-submitted.xml",
  ])("re-encodes the official QR of %s byte for byte", (file) => {
    const official = officialQr(file);
    expect(encodeQr(decodeQr(official))).toBe(official);
  });

  it("omits tag 9 on a standard document", () => {
    expect(decodeQr(officialQr("clearance-response-200-cleared.xml")).certificateSignature).toBeUndefined();
  });

  it("refuses a value longer than one length byte can state", () => {
    const fields = decodeQr(officialQr("reporting-request-simplified-invoice.xml"));
    expect(() => encodeQr({ ...fields, sellerName: "ش".repeat(128) })).toThrow(QrEncodingError);
  });

  it("refuses a QR longer than 700 base64 characters", () => {
    const fields = decodeQr(officialQr("reporting-request-simplified-invoice.xml"));
    expect(() => encodeQr({ ...fields, sellerName: "x".repeat(250) })).toThrow(/700/);
  });
});
