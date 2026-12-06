import { ZatcaTransportError } from "./errors";

/**
 * The HTTP edge of the ZATCA integration, behind an interface so everything
 * above it is exercised against a fake.
 *
 * NOTHING IN THIS REPOSITORY HAS CALLED ZATCA. `HttpZatcaTransport` is written
 * from the developer-portal OpenAPI documents kept in
 * `docs/references/zatca/api/` (reporting.json, clearance.json) and is tested
 * only against a recording `fetch`. Its first real call needs a CSID, which
 * needs the taxpayer's portal OTP.
 */
export type ZatcaCredentials = {
  /** The CSID as ZATCA returned it (`binarySecurityToken`) — the Basic-auth username. */
  binarySecurityToken: string;
  /** The `secret` issued with it — the Basic-auth password. */
  secret: string;
};

/** Request body of both the reporting and the clearance API (`InvoiceRequest`). */
export type ZatcaSubmitRequest = {
  invoiceHash: string;
  uuid: string;
  /** The signed XML, base64-encoded. */
  invoice: string;
};

/** What came back, uninterpreted: the provider owns what each status means. */
export type ZatcaApiResponse = { status: number; body: unknown; retryAfterSeconds?: number };

export interface ZatcaTransport {
  /** `POST /invoices/reporting/single` — simplified documents. */
  reportInvoice(apiBase: string, credentials: ZatcaCredentials, request: ZatcaSubmitRequest): Promise<ZatcaApiResponse>;
  /** `POST /invoices/clearance/single` — standard documents. */
  clearInvoice(apiBase: string, credentials: ZatcaCredentials, request: ZatcaSubmitRequest): Promise<ZatcaApiResponse>;
}

/**
 * The onboarding calls (compliance-csid.json, compliance-invoice.json,
 * onboarding.json, renewal.json). A separate interface from `ZatcaTransport` so
 * the submission path's fakes need not implement calls they never make.
 *
 * THE ONE-TIME PASSWORD comes from the taxpayer's Fatoora portal session and is
 * valid for about an hour. It is passed straight through to the `OTP` header:
 * never stored, never logged, never put in an error.
 */
export interface ZatcaOnboardingTransport {
  /** `POST /compliance` — CSR + OTP -> compliance CSID. */
  requestComplianceCsid(apiBase: string, input: { otp: string; csrBase64: string }): Promise<ZatcaApiResponse>;
  /** `POST /compliance/invoices` — one compliance-check document, authenticated with the compliance CSID. */
  checkComplianceInvoice(apiBase: string, credentials: ZatcaCredentials, request: ZatcaSubmitRequest): Promise<ZatcaApiResponse>;
  /** `POST /production/csids` — exchanges a compliance CSID that passed its checks for a production CSID. */
  requestProductionCsid(apiBase: string, credentials: ZatcaCredentials, input: { complianceRequestId: string }): Promise<ZatcaApiResponse>;
  /** `PATCH /production/csids` — renewal: a new CSR + OTP, authenticated with the current production CSID. */
  renewProductionCsid(apiBase: string, credentials: ZatcaCredentials, input: { otp: string; csrBase64: string }): Promise<ZatcaApiResponse>;
}

const REQUEST_TIMEOUT_MS = 30_000;

type HttpCall = { method: "POST" | "PATCH"; url: string; headers: Record<string, string>; body: unknown };

const basicAuth = (credentials: ZatcaCredentials) =>
  `Basic ${Buffer.from(`${credentials.binarySecurityToken}:${credentials.secret}`, "utf8").toString("base64")}`;

export class HttpZatcaTransport implements ZatcaTransport, ZatcaOnboardingTransport {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  reportInvoice(apiBase: string, credentials: ZatcaCredentials, request: ZatcaSubmitRequest): Promise<ZatcaApiResponse> {
    // `Clearance-Status` is a required header on both APIs ("0" clearance
    // disabled, "1" enabled). The OpenAPI document does not say which value a
    // REPORTING call should carry; "0" here and "1" on clearance is the reading
    // implemented, and it is UNVERIFIED (design spec §14).
    return this.post(`${apiBase}/invoices/reporting/single`, "0", credentials, request);
  }

  clearInvoice(apiBase: string, credentials: ZatcaCredentials, request: ZatcaSubmitRequest): Promise<ZatcaApiResponse> {
    return this.post(`${apiBase}/invoices/clearance/single`, "1", credentials, request);
  }

  requestComplianceCsid(apiBase: string, input: { otp: string; csrBase64: string }): Promise<ZatcaApiResponse> {
    return this.call({ method: "POST", url: `${apiBase}/compliance`, headers: { OTP: input.otp }, body: { csr: input.csrBase64 } });
  }

  checkComplianceInvoice(apiBase: string, credentials: ZatcaCredentials, request: ZatcaSubmitRequest): Promise<ZatcaApiResponse> {
    return this.call({
      method: "POST", url: `${apiBase}/compliance/invoices`, headers: { Authorization: basicAuth(credentials) }, body: request,
    });
  }

  requestProductionCsid(apiBase: string, credentials: ZatcaCredentials, input: { complianceRequestId: string }): Promise<ZatcaApiResponse> {
    return this.call({
      method: "POST", url: `${apiBase}/production/csids`, headers: { Authorization: basicAuth(credentials) },
      body: { compliance_request_id: input.complianceRequestId },
    });
  }

  renewProductionCsid(apiBase: string, credentials: ZatcaCredentials, input: { otp: string; csrBase64: string }): Promise<ZatcaApiResponse> {
    return this.call({
      method: "PATCH", url: `${apiBase}/production/csids`,
      headers: { Authorization: basicAuth(credentials), OTP: input.otp }, body: { csr: input.csrBase64 },
    });
  }

  private post(
    url: string, clearanceStatus: "0" | "1", credentials: ZatcaCredentials, request: ZatcaSubmitRequest,
  ): Promise<ZatcaApiResponse> {
    return this.call({
      method: "POST", url, headers: { Authorization: basicAuth(credentials), "Clearance-Status": clearanceStatus }, body: request,
    });
  }

  private async call(request: HttpCall): Promise<ZatcaApiResponse> {
    let response: Response;
    try {
      response = await this.fetchImpl(request.url, {
        method: request.method,
        headers: {
          "Accept": "application/json",
          "Accept-Language": "en",
          "Accept-Version": "V2",
          "Content-Type": "application/json",
          ...request.headers,
        },
        body: JSON.stringify(request.body),
        // A clearance "see other" is an instruction to this client, not a page to follow.
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      // The error's own message is NOT forwarded: it is third-party text about a
      // request whose headers carry a credential or a one-time password.
      const kind = err instanceof Error ? err.name : "unknown error";
      throw new ZatcaTransportError(`fiscal: the request to ZATCA did not complete (${kind})`);
    }
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Some statuses answer in plain text (406 does); keep it as text.
    }
    const retryAfter = Number(response.headers.get("retry-after"));
    return {
      status: response.status,
      body,
      ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
    };
  }
}
