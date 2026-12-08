/**
 * The `PaymentGateway` contract — shaped after `BillingProvider`
 * (`src/server/billing/provider.ts`): a readonly `name` and a few async
 * methods. Design: the 2026-12-07 addendum (§A3) to
 * `docs/ailab/specs/2026-07-24-payments-gateway-and-reconciliation-design.md`.
 *
 * ONE INSTANCE PER TENANT CONNECTION. Accounts are merchant-owned, so a gateway
 * is constructed from one tenant's decrypted credentials and never shared.
 */

export const GATEWAY_PROVIDERS = ["paymob", "fake"] as const;
export type GatewayProvider = (typeof GATEWAY_PROVIDERS)[number];

/** The two shopper-facing methods a gateway adds to checkout. */
export const GATEWAY_METHODS = ["card", "wallet"] as const;
export type GatewayMethod = (typeof GATEWAY_METHODS)[number];

export type GatewayMode = "test" | "live";

export type CreatePaymentInput = {
  /** Our reference for the payment attempt (sent as Paymob `special_reference`). Informational only — never used to resolve a callback. */
  reference: string;
  amountMinor: number;
  currency: string;
  method: GatewayMethod;
  payer: { firstName: string; lastName: string; email: string; phone: string };
  /** Must sum to `amountMinor` (Paymob rejects otherwise). */
  items: { name: string; amountMinor: number; quantity: number }[];
  notificationUrl: string;
  returnUrl: string;
  expiresInSeconds: number;
};

export type CreatedPayment = {
  /** The gateway's own order id — the HMAC-covered key a callback is correlated by. */
  gatewayOrderId: string;
  intentionId: string;
  /** Where the shopper's browser goes. Already checked against the gateway's checkout host. */
  checkoutUrl: string;
};

/**
 * Three outcomes, not two, and the third is the important one: `unknown` means
 * the request may or may not have moved money (timeout, 5xx, unparseable
 * answer). Only `succeeded` is ever recorded; `unknown` is never auto-retried.
 */
export type GatewayActionResult =
  | { outcome: "succeeded"; processorTxnId: string }
  | { outcome: "declined"; reason: string }
  | { outcome: "unknown"; reason: string };

/** A webhook exactly as received: the raw body text and the query string. */
export type RawWebhook = { body: string; query: URLSearchParams };

export type WebhookKind =
  /** A payment transaction's own result. */
  | "payment"
  /** The parent payment re-sent after a refund or void (`is_refunded` / `is_voided`). */
  | "reversal"
  /** A refund/capture/void child transaction (`has_parent_transaction`). */
  | "child";

export type ParsedWebhook = {
  /** Stable per (transaction, state): the dedupe key. */
  eventKey: string;
  kind: WebhookKind;
  processorTxnId: string;
  gatewayOrderId: string;
  merchantAccountId: string;
  amountMinor: number;
  currency: string;
  /** Terminal result for `payment` events; informational otherwise. */
  status: "succeeded" | "failed" | "pending" | "authorized";
  isLive: boolean;
  integrationId: string;
  /** Non-sensitive facts settlement matching will want. No full PAN ever exists in a callback; `last4` is Paymob's masked `pan`. */
  meta: {
    sourceType: string | null;
    sourceSubType: string | null;
    last4: string | null;
    merchantCommissionMinor: number | null;
  };
};

/**
 * One transaction a payout settles (#50). Money is signed integer minor units:
 * a refund line's `grossMinor` is negative, and `netMinor = grossMinor − feeMinor`.
 * `type` defaults to `payment`.
 */
export type SettlementLine = {
  processorTxnId: string;
  type?: "payment" | "refund" | "fee" | "adjustment";
  grossMinor: number;
  feeMinor: number;
  netMinor: number;
};

export type SettlementBatch = {
  externalBatchId: string;
  /** YYYY-MM-DD: the day the bank credit landed. */
  payoutDate: string;
  currency: string;
  /** The bank credit the provider reports for the batch, when it reports one. */
  reportedNetMinor?: number;
  lines: SettlementLine[];
};

/**
 * A transaction as the gateway's own inquiry API reports it (#49 review). The
 * webhook marks an order paid from THESE facts, never from the callback's:
 * `is_live` is outside Paymob's signed string, and a callback can be rebuilt
 * from the browser redirect's query.
 */
export type InquiredTransaction = {
  processorTxnId: string;
  gatewayOrderId: string | null;
  amountMinor: number;
  currency: string;
  success: boolean;
  pending: boolean;
  isLive: boolean;
  isAuth: boolean;
  isRefunded: boolean;
  isVoided: boolean;
  refundedAmountMinor: number;
};

export type TransactionInquiryResult =
  | { outcome: "found"; txn: InquiredTransaction }
  /** The gateway answered that no such transaction exists for this account. */
  | { outcome: "not_found" }
  /** No usable answer (timeout, 5xx, auth failure, unexpected shape): try again later. */
  | { outcome: "unreachable"; reason: string };

export type ConnectionTestResult =
  | { ok: true; merchantAccountId: string }
  | { ok: false; reason: "unauthorized" | "unreachable" | "unexpected_response" };

export interface PaymentGateway {
  readonly name: GatewayProvider;
  createPayment(input: CreatePaymentInput): Promise<CreatedPayment>;
  capture(input: { processorTxnId: string; amountMinor: number }): Promise<GatewayActionResult>;
  refund(input: { processorTxnId: string; amountMinor: number }): Promise<GatewayActionResult>;
  void(input: { processorTxnId: string }): Promise<GatewayActionResult>;
  /** Pure: verifies the signature with this connection's secret and normalizes. Throws `WebhookSignatureError` / `WebhookPayloadError`. */
  parseWebhook(raw: RawWebhook): ParsedWebhook;
  /** Asks the gateway itself what happened to one transaction. Read-only. */
  inquireTransaction(input: { processorTxnId: string }): Promise<TransactionInquiryResult>;
  fetchSettlement(range: { from: Date; to: Date }): Promise<SettlementBatch[]>;
  testConnection(): Promise<ConnectionTestResult>;
}
