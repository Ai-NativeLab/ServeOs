import type {
  FinalizedFiscalDocument, FiscalDocument, FiscalInvoiceInput, FiscalProvider, FiscalRefundInput, FiscalSaleInput,
  FiscalSubmitResult,
} from "../provider";
import type { EtaDocType } from "../schema";
import { FiscalDocumentError } from "../errors";
import { buildCreditNoteDocument, buildSimplifiedInvoiceDocument } from "./map-order";
import { ZatcaConfigError, ZatcaTransportError } from "./errors";
import { HttpZatcaTransport, type ZatcaApiResponse, type ZatcaCredentials, type ZatcaTransport } from "./transport";
import type { ZatcaEnvironment } from "./schema";

/**
 * What `submit` needs to reach ZATCA — resolved per EGS unit by `./config`,
 * secrets in memory only. `credentials` is a THUNK for the reason
 * `EtaConfig.erp.clientSecret` is one: decrypting it is the step that can fail,
 * and it should fail at the call that needs it.
 */
export type ZatcaConfig = {
  environment: ZatcaEnvironment;
  /** e.g. `https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal`. */
  apiBase: string;
  credentials: () => ZatcaCredentials;
  /** The unit is retired: it only reports what it already signed, and there is
   *  no renewing its certificate. Changes what a refusal of that certificate means. */
  unitRetired?: boolean;
};

/** The `wire` of a finalized ZATCA document: the signed XML and its hash. */
export type ZatcaWire = { xml: string; invoiceHash: string };

export class ZatcaStandardInvoiceNotEnabledError extends FiscalDocumentError {
  readonly code = "zatca-standard-invoice-not-enabled";
  constructor() {
    super(
      "fiscal: standard (B2B) tax invoices are not enabled for Saudi tenants yet — they must be cleared by ZATCA " +
        "before issue and need a buyer with a Saudi VAT number and national address, which no ServeOS surface captures.",
    );
    this.name = "ZatcaStandardInvoiceNotEnabledError";
  }
}

/** Standard documents are cleared; simplified ones are reported. The shared
 *  contract's doc types map as: e_receipt / return_receipt = simplified invoice
 *  / credit note; e_invoice / credit_note = their standard counterparts. */
function needsClearance(docType: EtaDocType): boolean {
  return docType === "e_invoice" || docType === "credit_note";
}

function asRecord(body: unknown): Record<string, unknown> {
  return body !== null && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : { message: typeof body === "string" ? body.slice(0, 500) : null };
}

/**
 * The Saudi fiscal provider: ZATCA "Fatoora" Phase 2.
 *
 * Steps 1–2 of the provider composition (build, then stamp) are pure and live
 * in `./map-order` and `./stamp`; this class adds the one networked step. ZATCA
 * answers a submission synchronously, so there is no polling and no lookup.
 */
export class ZatcaFiscalProvider implements FiscalProvider<ZatcaConfig> {
  readonly name = "zatca";

  constructor(private readonly transport: ZatcaTransport = new HttpZatcaTransport()) {}

  /** A sale as a simplified tax invoice. */
  buildReceipt(input: FiscalSaleInput): FiscalDocument {
    return buildSimplifiedInvoiceDocument(input);
  }

  /** A refund as a simplified credit note. */
  buildReturnReceipt(input: FiscalRefundInput): FiscalDocument {
    return buildCreditNoteDocument(input);
  }

  buildInvoice(_input: FiscalInvoiceInput): FiscalDocument {
    throw new ZatcaStandardInvoiceNotEnabledError();
  }

  async submit(finalized: FinalizedFiscalDocument, cfg: ZatcaConfig): Promise<FiscalSubmitResult> {
    const wire = finalized.wire as Partial<ZatcaWire>;
    if (!finalized.uuid || typeof wire.xml !== "string" || typeof wire.invoiceHash !== "string") {
      throw new Error("fiscal: a ZATCA document must be stamped (uuid, hash, signed XML) before it is submitted");
    }
    const request = {
      invoiceHash: wire.invoiceHash,
      uuid: finalized.uuid,
      invoice: Buffer.from(wire.xml, "utf8").toString("base64"),
    };
    const credentials = cfg.credentials();

    if (needsClearance(finalized.docType)) {
      const cleared = await this.transport.clearInvoice(cfg.apiBase, credentials, request);
      // 303: "Clearance is deactiviated. Please use the /invoices/reporting/single
      // endpoint instead." — the same document goes to reporting.
      if (cleared.status !== 303) return this.interpret(cleared, [200, 202, 208], wire.invoiceHash, cfg);
    }
    const reported = await this.transport.reportInvoice(cfg.apiBase, credentials, request);
    // 409: "Invoice was already Reported successfully earlier." That is what a
    // retry after a lost response looks like, so it settles as accepted.
    return this.interpret(reported, [200, 202, 409], wire.invoiceHash, cfg);
  }

  private interpret(response: ZatcaApiResponse, accepted: number[], invoiceHash: string, cfg: ZatcaConfig): FiscalSubmitResult {
    const responseJson = { httpStatus: response.status, ...asRecord(response.body) };
    if (accepted.includes(response.status)) return { status: "accepted", hashOrSignature: invoiceHash, responseJson };
    // 400 is ZATCA refusing THIS DOCUMENT (validation errors, hash mismatch).
    // Retrying the same bytes cannot change the answer.
    if (response.status === 400) return { status: "rejected", hashOrSignature: invoiceHash, responseJson };
    if (response.status === 401 || response.status === 403) {
      // A retired unit's certificate cannot be renewed, so "renew it" would be
      // advice nobody can follow: what it signed can no longer be sent with it
      // (revoked in the portal, most likely), and that is the owner's to know.
      if (cfg.unitRetired) {
        throw new ZatcaConfigError(
          "zatca-retired-certificate-refused",
          `fiscal: ZATCA refused a RETIRED EGS unit's certificate (HTTP ${response.status}) — it was probably revoked ` +
            "before the documents it signed were reported; they can no longer be sent with it.",
        );
      }
      throw new ZatcaConfigError(
        "zatca-credentials-refused",
        `fiscal: ZATCA refused this EGS unit's certificate (HTTP ${response.status}). It may be expired, revoked, ` +
          "or issued for a different environment — renew or re-onboard the unit.",
      );
    }
    if (response.status === 406) {
      throw new ZatcaConfigError("zatca-api-version", "fiscal: ZATCA does not accept API version V2 any more (HTTP 406)");
    }
    throw new ZatcaTransportError(`fiscal: ZATCA answered HTTP ${response.status}`, {
      status: response.status,
      ...(response.retryAfterSeconds ? { retryAfterSeconds: response.retryAfterSeconds } : {}),
    });
  }

  poll(_submissionUuid: string, _cfg: ZatcaConfig, _docType: EtaDocType): Promise<FiscalSubmitResult> {
    return Promise.reject(new Error("fiscal: ZATCA has no polling API — reporting and clearance are synchronous"));
  }
}
