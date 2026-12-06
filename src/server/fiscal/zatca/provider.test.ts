import { describe, it, expect } from "vitest";
import { ZatcaFiscalProvider, type ZatcaConfig } from "./provider";
import { ZatcaConfigError, ZatcaTransportError } from "./errors";
import { HttpZatcaTransport, type ZatcaApiResponse, type ZatcaSubmitRequest, type ZatcaTransport } from "./transport";
import { resolveFiscalProvider, resolveEtaFiscalProvider } from "../index";
import type { FinalizedFiscalDocument } from "../provider";

const cfg: ZatcaConfig = {
  environment: "sandbox",
  apiBase: "https://zatca.test/e-invoicing/developer-portal",
  credentials: () => ({ binarySecurityToken: "TOKEN", secret: "SECRET" }),
};

const finalized = (docType: FinalizedFiscalDocument["docType"] = "e_receipt"): FinalizedFiscalDocument => ({
  docType,
  wire: { xml: "<Invoice/>", invoiceHash: "aGFzaA==" },
  uuid: "8e6000cf-1a98-4174-b3e7-b5d5954bc10d",
  qrUrl: "cXI=",
});

/** A transport that answers from a script and records what it was asked. */
function fakeTransport(script: { report?: ZatcaApiResponse[]; clear?: ZatcaApiResponse[] }) {
  const calls: { api: "report" | "clear"; request: ZatcaSubmitRequest }[] = [];
  const next = (api: "report" | "clear", request: ZatcaSubmitRequest): Promise<ZatcaApiResponse> => {
    calls.push({ api, request });
    const response = script[api]?.shift();
    if (!response) throw new Error(`fake transport: unexpected ${api} call`);
    return Promise.resolve(response);
  };
  const transport: ZatcaTransport = {
    reportInvoice: (_base, _creds, request) => next("report", request),
    clearInvoice: (_base, _creds, request) => next("clear", request),
  };
  return { transport, calls };
}

const PASS = { validationResults: { warningMessages: [], errorMessages: [], status: "PASS" }, reportingStatus: "REPORTED" };

describe("ZatcaFiscalProvider.submit — simplified documents are reported", () => {
  it("sends the hash, the UUID and the base64 document to the reporting API", async () => {
    const { transport, calls } = fakeTransport({ report: [{ status: 200, body: PASS }] });
    await new ZatcaFiscalProvider(transport).submit(finalized(), cfg);
    expect(calls).toEqual([{
      api: "report",
      request: { invoiceHash: "aGFzaA==", uuid: "8e6000cf-1a98-4174-b3e7-b5d5954bc10d", invoice: Buffer.from("<Invoice/>").toString("base64") },
    }]);
  });

  it.each([
    [200, "reported"],
    [202, "reported with warnings"],
    [409, "already reported earlier"],
  ])("treats HTTP %i (%s) as accepted", async (status) => {
    const { transport } = fakeTransport({ report: [{ status, body: PASS }] });
    const result = await new ZatcaFiscalProvider(transport).submit(finalized(), cfg);
    expect(result.status).toBe("accepted");
    expect(result.responseJson).toMatchObject({ httpStatus: status, reportingStatus: "REPORTED" });
  });

  it("treats HTTP 400 as a rejection and keeps ZATCA's messages", async () => {
    const body = { validationResults: { errorMessages: [{ code: "BR-KSA-37", message: "building number" }], status: "ERROR" }, reportingStatus: "NOT_REPORTED" };
    const { transport } = fakeTransport({ report: [{ status: 400, body }] });
    const result = await new ZatcaFiscalProvider(transport).submit(finalized(), cfg);
    expect(result.status).toBe("rejected");
    expect(result.responseJson).toMatchObject({ httpStatus: 400, validationResults: body.validationResults });
  });

  it("raises a permanent configuration error when ZATCA refuses the credentials", async () => {
    const { transport } = fakeTransport({ report: [{ status: 401, body: { error: "Unauthorized" } }] });
    await expect(new ZatcaFiscalProvider(transport).submit(finalized(), cfg)).rejects.toBeInstanceOf(ZatcaConfigError);
  });

  it.each([429, 500, 503])("raises a retryable transport error on HTTP %i", async (status) => {
    const { transport } = fakeTransport({ report: [{ status, body: {} }] });
    await expect(new ZatcaFiscalProvider(transport).submit(finalized(), cfg)).rejects.toBeInstanceOf(ZatcaTransportError);
  });
});

describe("ZatcaFiscalProvider.submit — standard documents are cleared", () => {
  it.each([200, 202, 208])("treats HTTP %i as cleared and returns ZATCA's stamped document", async (status) => {
    const { transport, calls } = fakeTransport({
      clear: [{ status, body: { clearanceStatus: "CLEARED", clearedInvoice: "Y2xlYXJlZA==" } }],
    });
    const result = await new ZatcaFiscalProvider(transport).submit(finalized("e_invoice"), cfg);
    expect(calls[0].api).toBe("clear");
    expect(result.status).toBe("accepted");
    expect(result.responseJson.clearedInvoice).toBe("Y2xlYXJlZA==");
  });

  it("falls back to reporting when ZATCA answers that clearance is switched off", async () => {
    const { transport, calls } = fakeTransport({
      clear: [{ status: 303, body: { message: "Clearance is deactiviated." } }],
      report: [{ status: 200, body: PASS }],
    });
    const result = await new ZatcaFiscalProvider(transport).submit(finalized("e_invoice"), cfg);
    expect(calls.map((call) => call.api)).toEqual(["clear", "report"]);
    expect(result.status).toBe("accepted");
  });

  it("treats HTTP 400 as not cleared", async () => {
    const { transport } = fakeTransport({ clear: [{ status: 400, body: { clearanceStatus: "NOT_CLEARED" } }] });
    expect((await new ZatcaFiscalProvider(transport).submit(finalized("credit_note"), cfg)).status).toBe("rejected");
  });
});

describe("ZatcaFiscalProvider — the rest of the contract", () => {
  it("has no polling: ZATCA answers a submission synchronously", async () => {
    await expect(new ZatcaFiscalProvider(fakeTransport({}).transport).poll("x", cfg, "e_receipt")).rejects.toThrow(/synchronous/);
  });

  it("refuses to submit a document that was never stamped", async () => {
    const { transport } = fakeTransport({});
    await expect(new ZatcaFiscalProvider(transport).submit({ ...finalized(), uuid: null }, cfg)).rejects.toThrow(/stamped/);
  });
});

describe("provider selection", () => {
  it("routes Saudi tenants to ZATCA, Egyptian tenants to ETA, everyone else to the no-op", () => {
    expect(resolveFiscalProvider({ country: "SA" }).name).toBe("zatca");
    expect(resolveFiscalProvider({ country: "EG" }).name).toBe("eta");
    expect(resolveFiscalProvider({ country: "AE" }).name).toBe("noop");
  });

  it("keeps the ETA worker's resolver exactly as it was: ETA for Egypt, no-op otherwise", () => {
    expect(resolveEtaFiscalProvider({ country: "EG" }).name).toBe("eta");
    expect(resolveEtaFiscalProvider({ country: "SA" }).name).toBe("noop");
  });
});

describe("HttpZatcaTransport", () => {
  function recordingFetch(response: { status: number; body: string }) {
    const seen: { url: string; init: RequestInit }[] = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return new Response(response.body, { status: response.status });
    }) as typeof fetch;
    return { impl, seen };
  }
  const request: ZatcaSubmitRequest = { invoiceHash: "h", uuid: "u", invoice: "aQ==" };
  const creds = { binarySecurityToken: "TOKEN", secret: "SECRET" };

  it("posts to the documented reporting path with Basic auth and the V2 version header", async () => {
    const { impl, seen } = recordingFetch({ status: 200, body: JSON.stringify(PASS) });
    const response = await new HttpZatcaTransport(impl).reportInvoice(cfg.apiBase, creds, request);
    expect(response).toEqual({ status: 200, body: PASS });
    expect(seen[0].url).toBe("https://zatca.test/e-invoicing/developer-portal/invoices/reporting/single");
    expect(seen[0].init.method).toBe("POST");
    const headers = new Headers(seen[0].init.headers);
    expect(headers.get("authorization")).toBe(`Basic ${Buffer.from("TOKEN:SECRET").toString("base64")}`);
    expect(headers.get("accept-version")).toBe("V2");
    expect(headers.get("clearance-status")).toBe("0");
    expect(JSON.parse(String(seen[0].init.body))).toEqual(request);
  });

  it("posts to the documented clearance path with clearance switched on", async () => {
    const { impl, seen } = recordingFetch({ status: 200, body: "{}" });
    await new HttpZatcaTransport(impl).clearInvoice(cfg.apiBase, creds, request);
    expect(seen[0].url).toBe("https://zatca.test/e-invoicing/developer-portal/invoices/clearance/single");
    expect(new Headers(seen[0].init.headers).get("clearance-status")).toBe("1");
  });

  it("returns a non-JSON body as text rather than failing", async () => {
    const { impl } = recordingFetch({ status: 406, body: "This Version is not supported or not provided in the header." });
    expect((await new HttpZatcaTransport(impl).reportInvoice(cfg.apiBase, creds, request)).body)
      .toBe("This Version is not supported or not provided in the header.");
  });

  it("requests a compliance CSID with the one-time password in the OTP header and no credentials", async () => {
    const { impl, seen } = recordingFetch({ status: 200, body: "{}" });
    await new HttpZatcaTransport(impl).requestComplianceCsid(cfg.apiBase, { otp: "123345", csrBase64: "Q1NS" });
    expect(seen[0].url).toBe("https://zatca.test/e-invoicing/developer-portal/compliance");
    const headers = new Headers(seen[0].init.headers);
    expect(headers.get("otp")).toBe("123345");
    expect(headers.get("accept-version")).toBe("V2");
    expect(headers.get("authorization")).toBeNull();
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ csr: "Q1NS" });
  });

  it("sends compliance-check documents and the production CSID request with the compliance CSID as Basic auth", async () => {
    const { impl, seen } = recordingFetch({ status: 200, body: "{}" });
    const transport = new HttpZatcaTransport(impl);
    await transport.checkComplianceInvoice(cfg.apiBase, creds, request);
    await transport.requestProductionCsid(cfg.apiBase, creds, { complianceRequestId: "1234567890123" });
    expect(seen.map((call) => [call.init.method, call.url.replace(cfg.apiBase, "")])).toEqual([
      ["POST", "/compliance/invoices"], ["POST", "/production/csids"],
    ]);
    const basic = `Basic ${Buffer.from("TOKEN:SECRET").toString("base64")}`;
    expect(seen.map((call) => new Headers(call.init.headers).get("authorization"))).toEqual([basic, basic]);
    expect(JSON.parse(String(seen[1].init.body))).toEqual({ compliance_request_id: "1234567890123" });
  });

  it("renews with PATCH, carrying both the current CSID and a fresh one-time password", async () => {
    const { impl, seen } = recordingFetch({ status: 200, body: "{}" });
    await new HttpZatcaTransport(impl).renewProductionCsid(cfg.apiBase, creds, { otp: "654321", csrBase64: "Q1NS" });
    expect([seen[0].init.method, seen[0].url]).toEqual(["PATCH", "https://zatca.test/e-invoicing/developer-portal/production/csids"]);
    const headers = new Headers(seen[0].init.headers);
    expect(headers.get("otp")).toBe("654321");
    expect(headers.get("authorization")).toBe(`Basic ${Buffer.from("TOKEN:SECRET").toString("base64")}`);
  });

  it("turns a network failure into a retryable transport error that does not leak the credentials", async () => {
    const impl = (async () => { throw new Error("connect ECONNREFUSED TOKEN:SECRET"); }) as unknown as typeof fetch;
    const failure = await new HttpZatcaTransport(impl).reportInvoice(cfg.apiBase, creds, request).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(ZatcaTransportError);
    expect(String((failure as Error).message)).not.toContain("SECRET");
  });
});
