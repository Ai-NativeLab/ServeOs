import { describe, it, expect } from "vitest";
import { NoopFiscalProvider } from "./noop-provider";
import { EtaFiscalProvider } from "./eta-provider";
import { resolveFiscalProvider } from "./index";
import type {
  FiscalProvider,
  FiscalDocument,
  FiscalDocLine,
  FiscalSaleInput,
  FiscalRefundInput,
  FiscalInvoiceInput,
  FiscalSubmitResult,
  FinalizedFiscalDocument,
  EtaConfig,
} from "./provider";

/** 64-hex, shaped like the self-computed SHA-256 uuid a real receipt would carry. */
const RECEIPT_UUID = "a".repeat(64);
const RETURN_UUID = "b".repeat(64);

/** A single coherent tax breakdown row, reused at both document and line
 *  level in the fixtures below (14% VAT on a 100.00 line). */
const TAX_BREAKDOWN: FiscalDocument["taxTotals"] = [{ taxType: "T1", taxSubType: null, rate: "14", amount: "14.00" }];

/** One arithmetically coherent fixture line: 100.00 unit price, no
 *  discount, 14.00 VAT — lineTotal is the pre-tax amount (100.00), matching
 *  the document's subtotal below. */
const FIXTURE_LINE: FiscalDocLine = {
  itemCode: "0000000000017",
  internalCode: "test-product",
  codeSource: "gs1",
  taxType: "T1",
  taxSubType: null,
  unitType: "EA",
  description: "Test item",
  quantity: 1,
  unitPrice: "100.00",
  discountAmount: "0.00",
  taxes: TAX_BREAKDOWN,
  lineTotal: "100.00",
};

/** A fake provider proving the FiscalProvider contract with zero ETA detail
 *  — every method returns a canned, shape-correct fixture. The `implements`
 *  clause below is itself the main contract check: this class only compiles
 *  if its methods satisfy FiscalProvider exactly. */
class FakeFiscalProvider implements FiscalProvider {
  readonly name = "fake";

  buildReceipt(): FiscalDocument {
    return {
      docType: "e_receipt",
      uuid: RECEIPT_UUID,
      previousUuid: "",
      referenceUuid: null,
      referenceOldUuid: null,
      buyer: null,
      lines: [FIXTURE_LINE],
      subtotal: "100.00",
      discountTotal: "0.00",
      feesTotal: "15.00",
      taxTotals: TAX_BREAKDOWN,
      total: "129.00", // subtotal - discountTotal + feesTotal + tax(14.00)
      paymentMethodCode: "C",
      currency: "EGP",
      issuedAt: "2026-07-24T00:00:00.000Z",
    };
  }

  buildReturnReceipt(): FiscalDocument {
    return {
      docType: "return_receipt",
      uuid: RETURN_UUID,
      previousUuid: "",
      referenceUuid: "PARENT-UUID",
      referenceOldUuid: null,
      buyer: null,
      lines: [FIXTURE_LINE],
      subtotal: "100.00",
      discountTotal: "0.00",
      feesTotal: "15.00",
      taxTotals: TAX_BREAKDOWN,
      total: "129.00",
      paymentMethodCode: "C",
      currency: "EGP",
      issuedAt: "2026-07-24T00:00:00.000Z",
    };
  }

  /** ETA assigns an invoice's identity, so the built document carries no uuid
   *  and no chain link — the shape `buildInvoice` really returns. */
  buildInvoice(): FiscalDocument {
    return {
      docType: "e_invoice",
      uuid: null,
      previousUuid: null,
      referenceUuid: null,
      referenceOldUuid: null,
      buyer: {
        type: "B",
        id: "313717919",
        name: "Receiver Co",
        address: { country: "EG", governate: "Cairo", regionCity: "Nasr City", street: "1 Test", buildingNumber: "1" },
      },
      lines: [FIXTURE_LINE],
      subtotal: "100.00",
      discountTotal: "0.00",
      feesTotal: "15.00",
      taxTotals: TAX_BREAKDOWN,
      total: "129.00",
      paymentMethodCode: "C",
      currency: "EGP",
      issuedAt: "2026-07-24T00:00:00.000Z",
    };
  }

  async submit(): Promise<FiscalSubmitResult> {
    return { status: "accepted", etaUuid: RECEIPT_UUID, qrPayload: "QR", responseJson: {} };
  }

  async poll(): Promise<FiscalSubmitResult> {
    return { status: "accepted", etaUuid: RECEIPT_UUID, responseJson: {} };
  }
}

describe("resolveFiscalProvider", () => {
  it("returns the ETA provider for an EG tenant", () => {
    expect(resolveFiscalProvider({ country: "EG" }).name).toBe("eta");
  });

  it("returns the same eta singleton across calls", () => {
    expect(resolveFiscalProvider({ country: "EG" })).toBe(resolveFiscalProvider({ country: "EG" }));
  });

  // Saudi Arabia was the stand-in "non-EG tenant" here until it got a provider
  // of its own (#221); the no-op cases now use a country that still has none.
  it("returns the ZATCA provider for an SA tenant", () => {
    expect(resolveFiscalProvider({ country: "SA" }).name).toBe("zatca");
  });

  it("returns the no-op provider for a tenant in neither Egypt nor Saudi Arabia", () => {
    expect(resolveFiscalProvider({ country: "AE" }).name).toBe("noop");
  });

  it("returns the same noop singleton across calls", () => {
    expect(resolveFiscalProvider({ country: "AE" })).toBe(resolveFiscalProvider({ country: "AE" }));
  });
});

describe("NoopFiscalProvider", () => {
  it("submit returns skipped and writes nothing", async () => {
    const res = await new NoopFiscalProvider().submit({} as FinalizedFiscalDocument, {} as EtaConfig);
    expect(res).toEqual({ status: "skipped", responseJson: {} });
  });

  it("poll returns skipped and writes nothing", async () => {
    const res = await new NoopFiscalProvider().poll("some-submission-uuid", {} as EtaConfig, "e_receipt");
    expect(res).toEqual({ status: "skipped", responseJson: {} });
  });

  it("every builder throws — non-EG tenants never build fiscal documents", () => {
    const noop = new NoopFiscalProvider();
    expect(() => noop.buildReceipt({} as FiscalSaleInput)).toThrow();
    expect(() => noop.buildReturnReceipt({} as FiscalRefundInput)).toThrow();
    expect(() => noop.buildInvoice({} as FiscalInvoiceInput)).toThrow();
  });
});

describe("EtaFiscalProvider", () => {
  it("is named eta", () => {
    expect(new EtaFiscalProvider().name).toBe("eta");
  });

  it("routes submit/poll through its injectable fetch, starting at the identity service", async () => {
    // build*/buildReturnReceipt delegate to ./build-document; their mapping is
    // covered in build-document.test.ts against real Order/Refund fixtures.
    // The submit/poll request and response mapping is covered in full in
    // eta-provider.test.ts — asserted here is only that the HTTP seam exists,
    // that nothing reaches the real network, and that a connection failure
    // arrives as a typed (retryable) error rather than a raw one.
    const urls: string[] = [];
    const eta = new EtaFiscalProvider(async (input) => {
      urls.push(String(input));
      throw new Error("no network in this test");
    });
    const cfg: EtaConfig = {
      rin: "200173707",
      environment: "preprod",
      erp: { clientId: "erp-client-id", clientSecret: () => "s3cret" },
      device: null,
      signingKey: () => null,
    };

    await expect(eta.poll("submission-uuid", cfg, "e_receipt")).rejects.toThrow(/ETA request failed/);
    // Authentication happens on the identity service, not the API host.
    expect(urls).toEqual(["https://id.preprod.eta.gov.eg/connect/token"]);
  });
});

describe("FiscalProvider contract (fake)", () => {
  const p = new FakeFiscalProvider();

  it("builds a receipt with a self-computed uuid and an empty chain head", () => {
    const doc = p.buildReceipt();
    expect(doc.docType).toBe("e_receipt");
    expect(doc.uuid).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.previousUuid).toBe("");
    expect(doc.referenceUuid).toBeNull();
  });

  it("carries the widened money model verbatim, at both document and line level", () => {
    const doc = p.buildReceipt();
    expect(doc.subtotal).toBe("100.00");
    expect(doc.discountTotal).toBe("0.00");
    expect(doc.feesTotal).toBe("15.00");
    expect(doc.taxTotals).toEqual([{ taxType: "T1", taxSubType: null, rate: "14", amount: "14.00" }]);
    expect(doc.lines[0].discountAmount).toBe("0.00");
    expect(doc.lines[0].taxes).toEqual([{ taxType: "T1", taxSubType: null, rate: "14", amount: "14.00" }]);
  });

  it("builds a return receipt referencing the original document's uuid", () => {
    const doc = p.buildReturnReceipt();
    expect(doc.docType).toBe("return_receipt");
    expect(doc.referenceUuid).toBe("PARENT-UUID");
  });

  it("submits and polls, round-tripping a FiscalSubmitResult", async () => {
    const submitRes = await p.submit();
    expect(submitRes.status).toBe("accepted");
    expect(submitRes.responseJson).toEqual({});

    const pollRes = await p.poll();
    expect(pollRes.status).toBe("accepted");
  });
});
