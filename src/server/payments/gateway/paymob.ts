import { verifyPaymobHmac } from "./paymob-hmac";
import { TransportError, type GatewayTransport, type TransportResponse } from "./transport";
import { GatewayPaymentStartError, GatewaySettlementUnsupportedError, WebhookPayloadError, WebhookSignatureError } from "./errors";
import type {
  ConnectionTestResult, CreatePaymentInput, CreatedPayment, GatewayActionResult, GatewayMethod,
  ParsedWebhook, PaymentGateway, RawWebhook, SettlementBatch, TransactionInquiryResult,
} from "./types";

/**
 * Paymob (Egypt), on the merchant's OWN account. Every endpoint, header and
 * field below is cited in the 2026-12-07 addendum §A2; anything not on a Paymob
 * page is in its UNVERIFIED ledger (§A9).
 *
 * NOTHING HERE LOGS, AND NO ERROR CARRIES A RESPONSE BODY. A Paymob error body
 * can echo request fields; an error message only ever says which outcome and
 * which HTTP status.
 */

/** Egypt base URL — `getting-started/overview.md`. Test and live share it; the keys decide the mode. */
export const PAYMOB_API_BASE = "https://accept.paymob.com";
/** Egypt hosted checkout — `checkout-experiences/unified-checkout-redirection.md` (UNVERIFIED §A9.1: GitHub skill names accept.paymob.com/unifiedcheckout). */
export const PAYMOB_CHECKOUT_BASE = "https://eg.checkout.paymob.com/";
const CHECKOUT_HOSTS = new Set(["eg.checkout.paymob.com", "accept.paymob.com"]);

const TIMEOUT_MS = 15_000;

export type PaymobCredentials = { secretKey: string; publicKey: string; apiKey: string; hmacSecret: string };

export type PaymobGatewayOptions = {
  credentials: PaymobCredentials;
  integrationIds: Partial<Record<GatewayMethod, string>>;
  transport: GatewayTransport;
};

export function isAllowedCheckoutUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && CHECKOUT_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const idString = (v: unknown): string | null =>
  (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) ? String(v)
    : (typeof v === "string" && /^\d{1,20}$/.test(v)) ? v
    : null;

function parseCallbackBody(body: string): Obj {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new WebhookPayloadError("not json");
  }
  if (!isObj(parsed) || parsed.type !== "TRANSACTION" || !isObj(parsed.obj)) throw new WebhookPayloadError("not a transaction callback");
  return parsed.obj;
}

/**
 * The merchant account a callback CLAIMS to come from — read before anything is
 * verified, because the secret to verify with depends on it. Safe because the
 * claim is only ever used to pick whose secret to verify with: a forged
 * `profile_id` selects a secret the forger does not have.
 */
export function peekPaymobWebhook(body: string): { merchantAccountId: string } {
  const obj = parseCallbackBody(body);
  const merchantAccountId = idString(obj.profile_id);
  if (!merchantAccountId) throw new WebhookPayloadError("no profile_id");
  return { merchantAccountId };
}

export class PaymobGateway implements PaymentGateway {
  readonly name = "paymob" as const;
  constructor(private readonly opts: PaymobGatewayOptions) {}

  private headers(): Record<string, string> {
    return { Authorization: `Token ${this.opts.credentials.secretKey}`, "Content-Type": "application/json" };
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatedPayment> {
    const integrationId = this.opts.integrationIds[input.method];
    if (!integrationId || !/^\d+$/.test(integrationId)) throw new GatewayPaymentStartError("declined", `no integration id for ${input.method}`);
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) throw new GatewayPaymentStartError("declined", "amount must be a positive integer of minor units");
    const itemsTotal = input.items.reduce((s, i) => s + i.amountMinor * i.quantity, 0);
    if (itemsTotal !== input.amountMinor) throw new GatewayPaymentStartError("declined", "items do not sum to amount");

    let res: TransportResponse;
    try {
      res = await this.opts.transport.send({
        method: "POST",
        url: `${PAYMOB_API_BASE}/v1/intention/`,
        headers: this.headers(),
        timeoutMs: TIMEOUT_MS,
        body: {
          amount: input.amountMinor,
          currency: input.currency,
          payment_methods: [Number(integrationId)],
          // `name` is documented as max 50 characters.
          items: input.items.map((i) => ({ name: i.name.slice(0, 50), amount: i.amountMinor, quantity: i.quantity })),
          billing_data: {
            first_name: input.payer.firstName,
            last_name: input.payer.lastName,
            email: input.payer.email,
            phone_number: input.payer.phone,
          },
          special_reference: input.reference,
          notification_url: input.notificationUrl,
          redirection_url: input.returnUrl,
          expiration: input.expiresInSeconds,
        },
      });
    } catch (e) {
      throw new GatewayPaymentStartError("unknown", e instanceof TransportError ? e.kind : "transport");
    }
    if (res.status >= 400 && res.status < 500) throw new GatewayPaymentStartError("declined", `http_${res.status}`);
    if (res.status < 200 || res.status >= 300) throw new GatewayPaymentStartError("unknown", `http_${res.status}`);
    const b = isObj(res.body) ? res.body : {};
    const gatewayOrderId = idString(b.intention_order_id);
    const clientSecret = typeof b.client_secret === "string" ? b.client_secret : null;
    const intentionId = typeof b.id === "string" ? b.id : idString(b.id);
    if (!gatewayOrderId || !clientSecret || !intentionId) throw new GatewayPaymentStartError("unknown", "unexpected_response");

    const checkoutUrl = `${PAYMOB_CHECKOUT_BASE}?publicKey=${encodeURIComponent(this.opts.credentials.publicKey)}&clientSecret=${encodeURIComponent(clientSecret)}`;
    return { gatewayOrderId, intentionId, checkoutUrl };
  }

  /** Refund / void / capture share one answer shape: a transaction object with `success` and `pending`. */
  private async action(path: string, body: Obj, processorTxnId: string): Promise<GatewayActionResult> {
    if (!/^\d{1,20}$/.test(processorTxnId)) return { outcome: "declined", reason: "invalid_transaction_id" };
    let res: TransportResponse;
    try {
      res = await this.opts.transport.send({
        method: "POST", url: `${PAYMOB_API_BASE}${path}`, headers: this.headers(), timeoutMs: TIMEOUT_MS,
        body: { transaction_id: Number(processorTxnId), ...body },
      });
    } catch (e) {
      return { outcome: "unknown", reason: e instanceof TransportError ? e.kind : "transport" };
    }
    if (res.status >= 400 && res.status < 500) return { outcome: "declined", reason: `http_${res.status}` };
    if (res.status < 200 || res.status >= 300) return { outcome: "unknown", reason: `http_${res.status}` };
    if (!isObj(res.body)) return { outcome: "unknown", reason: "unexpected_response" };
    const id = idString(res.body.id);
    if (res.body.pending === true) return { outcome: "unknown", reason: "pending" };
    if (res.body.success === true && id) return { outcome: "succeeded", processorTxnId: id };
    if (res.body.success === false) return { outcome: "declined", reason: "declined" };
    return { outcome: "unknown", reason: "unexpected_response" };
  }

  refund(input: { processorTxnId: string; amountMinor: number }): Promise<GatewayActionResult> {
    return this.action("/api/acceptance/void_refund/refund", { amount_cents: input.amountMinor }, input.processorTxnId);
  }

  void(input: { processorTxnId: string }): Promise<GatewayActionResult> {
    return this.action("/api/acceptance/void_refund/void", {}, input.processorTxnId);
  }

  capture(input: { processorTxnId: string; amountMinor: number }): Promise<GatewayActionResult> {
    return this.action("/api/acceptance/capture", { amount_cents: input.amountMinor }, input.processorTxnId);
  }

  parseWebhook(raw: RawWebhook): ParsedWebhook {
    const obj = parseCallbackBody(raw.body);
    const hmac = raw.query.get("hmac");
    if (!verifyPaymobHmac(obj, hmac, this.opts.credentials.hmacSecret)) throw new WebhookSignatureError();

    const processorTxnId = idString(obj.id);
    const order = isObj(obj.order) ? obj.order : null;
    const gatewayOrderId = order ? idString(order.id) : null;
    const merchantAccountId = idString(obj.profile_id);
    const amountMinor = obj.amount_cents;
    if (!processorTxnId || !gatewayOrderId || !merchantAccountId) throw new WebhookPayloadError("missing ids");
    if (typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new WebhookPayloadError("bad amount");
    if (typeof obj.currency !== "string" || !/^[A-Z]{3}$/.test(obj.currency)) throw new WebhookPayloadError("bad currency");

    const kind = obj.is_voided === true || obj.is_refunded === true ? "reversal" : obj.has_parent_transaction === true ? "child" : "payment";
    const status = obj.pending === true ? "pending"
      : obj.success === true ? (obj.is_auth === true ? "authorized" : "succeeded")
      : "failed";
    const source = isObj(obj.source_data) ? obj.source_data : {};
    const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v.slice(0, 64) : null);
    const commission = obj.merchant_commission;

    return {
      eventKey: `${processorTxnId}:${(hmac as string).toLowerCase()}`,
      kind,
      processorTxnId,
      gatewayOrderId,
      merchantAccountId,
      amountMinor,
      currency: obj.currency,
      status,
      // UNVERIFIED §A9.12: absence is treated as not-live.
      isLive: obj.is_live === true,
      integrationId: idString(obj.integration_id) ?? "",
      meta: {
        sourceType: str(source.type),
        sourceSubType: str(source.sub_type),
        last4: typeof source.pan === "string" && /^\d{4}$/.test(source.pan) ? source.pan : null,
        merchantCommissionMinor: typeof commission === "number" && Number.isFinite(commission) ? commission : null,
      },
    };
  }

  async fetchSettlement(_range: { from: Date; to: Date }): Promise<SettlementBatch[]> {
    void _range;
    throw new GatewaySettlementUnsupportedError("paymob");
  }

  /** `POST /api/auth/tokens` with the API key → a token (`authentication-request-generate-auth-token-1.md`). Null when no usable token came back. */
  private async authToken(): Promise<string | null> {
    let res: TransportResponse;
    try {
      res = await this.opts.transport.send({
        method: "POST", url: `${PAYMOB_API_BASE}/api/auth/tokens`, headers: { "Content-Type": "application/json" },
        timeoutMs: TIMEOUT_MS, body: { api_key: this.opts.credentials.apiKey },
      });
    } catch {
      return null;
    }
    if (res.status < 200 || res.status >= 300 || !isObj(res.body) || typeof res.body.token !== "string" || !res.body.token) return null;
    return res.body.token;
  }

  /**
   * `GET /api/acceptance/transactions/{transaction_id}` with the auth token as
   * a Bearer token (`transaction-inquiry-apis/transaction-inquiry/by-transaction-id.md`,
   * addendum §A2). Every field read here is in that page's response sample;
   * an answer for a different transaction, or of an unexpected shape, is
   * `unreachable` (try again), never "found".
   */
  async inquireTransaction(input: { processorTxnId: string }): Promise<TransactionInquiryResult> {
    if (!/^\d{1,20}$/.test(input.processorTxnId)) return { outcome: "not_found" };
    const token = await this.authToken();
    if (!token) return { outcome: "unreachable", reason: "auth" };
    let res: TransportResponse;
    try {
      res = await this.opts.transport.send({
        method: "GET", url: `${PAYMOB_API_BASE}/api/acceptance/transactions/${input.processorTxnId}`,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, timeoutMs: TIMEOUT_MS,
      });
    } catch (e) {
      return { outcome: "unreachable", reason: e instanceof TransportError ? e.kind : "transport" };
    }
    if (res.status === 404) return { outcome: "not_found" };
    if (res.status < 200 || res.status >= 300) return { outcome: "unreachable", reason: `http_${res.status}` };
    const b = res.body;
    if (!isObj(b) || idString(b.id) !== input.processorTxnId) return { outcome: "unreachable", reason: "unexpected_response" };
    const amountMinor = b.amount_cents;
    const refunded = b.refunded_amount_cents ?? 0;
    const bool = (v: unknown) => v === true;
    if (typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor < 0) return { outcome: "unreachable", reason: "unexpected_response" };
    if (typeof refunded !== "number" || !Number.isSafeInteger(refunded) || refunded < 0) return { outcome: "unreachable", reason: "unexpected_response" };
    if (typeof b.currency !== "string" || !/^[A-Z]{3}$/.test(b.currency)) return { outcome: "unreachable", reason: "unexpected_response" };
    if (typeof b.success !== "boolean" || typeof b.pending !== "boolean") return { outcome: "unreachable", reason: "unexpected_response" };
    const order = isObj(b.order) ? b.order : null;
    return {
      outcome: "found",
      txn: {
        processorTxnId: input.processorTxnId,
        gatewayOrderId: order ? idString(order.id) : null,
        amountMinor, currency: b.currency, success: b.success, pending: b.pending,
        // UNVERIFIED §A9.12 applies here too: absence is read as not-live.
        isLive: bool(b.is_live), isAuth: bool(b.is_auth), isRefunded: bool(b.is_refunded), isVoided: bool(b.is_voided),
        refundedAmountMinor: refunded,
      },
    };
  }

  async testConnection(): Promise<ConnectionTestResult> {
    let res: TransportResponse;
    // Not `authToken()`: this one needs the status to tell "wrong key" from "down".
    try {
      res = await this.opts.transport.send({
        method: "POST", url: `${PAYMOB_API_BASE}/api/auth/tokens`, headers: { "Content-Type": "application/json" },
        timeoutMs: TIMEOUT_MS, body: { api_key: this.opts.credentials.apiKey },
      });
    } catch {
      return { ok: false, reason: "unreachable" };
    }
    if (res.status >= 400 && res.status < 500) return { ok: false, reason: "unauthorized" };
    if (res.status < 200 || res.status >= 300) return { ok: false, reason: "unreachable" };
    const profile = isObj(res.body) && isObj(res.body.profile) ? res.body.profile : null;
    const merchantAccountId = profile ? idString(profile.id) : null;
    return merchantAccountId ? { ok: true, merchantAccountId } : { ok: false, reason: "unexpected_response" };
  }
}
