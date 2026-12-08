import { signPaymobObj } from "./paymob-hmac";
import { PaymobGateway } from "./paymob";
import { GatewayPaymentStartError, GatewaySettlementUnsupportedError } from "./errors";
import type {
  ConnectionTestResult, CreatePaymentInput, CreatedPayment, GatewayActionResult, InquiredTransaction, ParsedWebhook,
  PaymentGateway, RawWebhook, SettlementBatch, TransactionInquiryResult,
} from "./types";

/**
 * A `PaymentGateway` with no network, for tests (and the mirror of
 * `ManualBillingProvider` in the billing module): it proves the app depends on
 * the interface, not on Paymob.
 *
 * Its callbacks use Paymob's wire shape and HMAC rule on purpose, so a
 * test that drives the webhook route with a FakeGateway callback exercises the
 * real parse/verify path. `parseWebhook` delegates to that path.
 */
export type FakeGatewayOptions = {
  merchantAccountId?: string;
  hmacSecret?: string;
  /** What `createPayment` does: succeed (default) or throw a start error. */
  start?: "ok" | "declined" | "unknown";
  /** What refund / void / capture answer. */
  action?: "succeeded" | "declined" | "unknown";
  connection?: ConnectionTestResult;
  checkoutBase?: string;
  /** What `inquireTransaction` does: answer from the fake's ledger (default), or not. */
  inquiry?: "ok" | "unreachable" | "not_found";
  /** What `fetchSettlement` returns (#50). Absent: it throws `GatewaySettlementUnsupportedError`, as Paymob does. */
  settlement?: SettlementBatch[];
};

/**
 * Every transaction a fake callback was made for, keyed by its id — what the
 * fake's "Paymob" knows, answered by `inquireTransaction`. On `globalThis` so
 * the local stand-in checkout page and the webhook route share it even when a
 * dev server loads this module more than once.
 */
const FAKE_LEDGER_KEY = Symbol.for("serveos.fakeGatewayLedger");
function fakeLedger(): Map<string, InquiredTransaction> {
  const g = globalThis as unknown as Record<symbol, Map<string, InquiredTransaction> | undefined>;
  return (g[FAKE_LEDGER_KEY] ??= new Map());
}

export type FakeCallbackInput = {
  gatewayOrderId: string;
  amountMinor: number;
  currency?: string;
  processorTxnId?: string;
  success?: boolean;
  pending?: boolean;
  isLive?: boolean;
  isAuth?: boolean;
  isRefunded?: boolean;
  isVoided?: boolean;
  hasParent?: boolean;
  merchantAccountId?: string;
  sourceType?: "card" | "wallet";
};

let seq = 1000;

export class FakeGateway implements PaymentGateway {
  readonly name = "fake" as const;
  readonly calls: Array<{ op: string; input: unknown }> = [];
  readonly merchantAccountId: string;
  readonly hmacSecret: string;

  constructor(private readonly opts: FakeGatewayOptions = {}) {
    this.merchantAccountId = opts.merchantAccountId ?? "900001";
    this.hmacSecret = opts.hmacSecret ?? "fake-hmac-secret";
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatedPayment> {
    this.calls.push({ op: "createPayment", input });
    if (this.opts.start === "declined") throw new GatewayPaymentStartError("declined", "http_400");
    if (this.opts.start === "unknown") throw new GatewayPaymentStartError("unknown", "timeout");
    // Unique across dev-server restarts too (the e2e database outlives the process).
    const gatewayOrderId = String(Date.now() * 10 + (++seq % 10));
    if (this.opts.checkoutBase) {
      // The local stand-in for the hosted page (/api/payments/fake-checkout) needs
      // to know what it is "paying" and where to send the shopper back.
      const q = new URLSearchParams({
        account: this.merchantAccountId, order: gatewayOrderId, amount: String(input.amountMinor),
        currency: input.currency, return: input.returnUrl,
      });
      return { gatewayOrderId, intentionId: `pi_fake_${gatewayOrderId}`, checkoutUrl: `${this.opts.checkoutBase}?${q.toString()}` };
    }
    return { gatewayOrderId, intentionId: `pi_fake_${gatewayOrderId}`, checkoutUrl: `https://eg.checkout.paymob.com/?publicKey=pk_fake&clientSecret=csk_fake_${gatewayOrderId}` };
  }

  private act(op: string, input: unknown): GatewayActionResult {
    this.calls.push({ op, input });
    const outcome = this.opts.action ?? "succeeded";
    if (outcome === "succeeded") {
      const i = input as { processorTxnId: string; amountMinor?: number };
      const t = fakeLedger().get(i.processorTxnId);
      if (t && op === "refund") fakeLedger().set(t.processorTxnId, { ...t, isRefunded: true, refundedAmountMinor: t.refundedAmountMinor + (i.amountMinor ?? 0) });
      if (t && op === "void") fakeLedger().set(t.processorTxnId, { ...t, isVoided: true });
      return { outcome, processorTxnId: String(++seq) };
    }
    return { outcome, reason: outcome === "declined" ? "declined" : "timeout" };
  }

  async capture(input: { processorTxnId: string; amountMinor: number }) { return this.act("capture", input); }
  async refund(input: { processorTxnId: string; amountMinor: number }) { return this.act("refund", input); }
  async void(input: { processorTxnId: string }) { return this.act("void", input); }

  parseWebhook(raw: RawWebhook): ParsedWebhook {
    const paymob = new PaymobGateway({
      credentials: { secretKey: "", publicKey: "", apiKey: "", hmacSecret: this.hmacSecret },
      integrationIds: {},
      transport: { send: async () => { throw new Error("fake gateway has no transport"); } },
    });
    return paymob.parseWebhook(raw);
  }

  async fetchSettlement(range: { from: Date; to: Date }): Promise<SettlementBatch[]> {
    this.calls.push({ op: "fetchSettlement", input: range });
    if (!this.opts.settlement) throw new GatewaySettlementUnsupportedError("fake");
    return this.opts.settlement.map((b) => ({ ...b, lines: b.lines.map((l) => ({ ...l })) }));
  }

  async inquireTransaction(input: { processorTxnId: string }): Promise<TransactionInquiryResult> {
    this.calls.push({ op: "inquireTransaction", input });
    if (this.opts.inquiry === "unreachable") return { outcome: "unreachable", reason: "timeout" };
    const txn = this.opts.inquiry === "not_found" ? undefined : fakeLedger().get(input.processorTxnId);
    return txn ? { outcome: "found", txn: { ...txn } } : { outcome: "not_found" };
  }

  async testConnection(): Promise<ConnectionTestResult> {
    this.calls.push({ op: "testConnection", input: null });
    return this.opts.connection ?? { ok: true, merchantAccountId: this.merchantAccountId };
  }

  /** A signed Paymob-shaped processed callback, as the webhook route receives it. */
  callback(input: FakeCallbackInput): RawWebhook & { processorTxnId: string } {
    const processorTxnId = input.processorTxnId ?? String(++seq);
    const obj: Record<string, unknown> = {
      id: Number(processorTxnId),
      pending: input.pending ?? false,
      amount_cents: input.amountMinor,
      success: input.success ?? true,
      is_auth: input.isAuth ?? false,
      is_capture: false,
      is_standalone_payment: true,
      is_voided: input.isVoided ?? false,
      is_refunded: input.isRefunded ?? false,
      is_3d_secure: true,
      integration_id: 4097558,
      profile_id: Number(input.merchantAccountId ?? this.merchantAccountId),
      has_parent_transaction: input.hasParent ?? false,
      order: { id: Number(input.gatewayOrderId), merchant_order_id: null },
      created_at: "2026-12-07T10:00:00.000000",
      currency: input.currency ?? "EGP",
      is_live: input.isLive ?? false,
      owner: 1,
      error_occured: false,
      merchant_commission: 0,
      source_data: input.sourceType === "wallet"
        ? { pan: "01010101010", type: "wallet", sub_type: "wallet" }
        : { pan: "2346", type: "card", sub_type: "MasterCard" },
    };
    const hmac = signPaymobObj(obj, this.hmacSecret);
    fakeLedger().set(processorTxnId, {
      processorTxnId, gatewayOrderId: input.gatewayOrderId, amountMinor: input.amountMinor, currency: input.currency ?? "EGP",
      success: input.success ?? true, pending: input.pending ?? false, isLive: input.isLive ?? false, isAuth: input.isAuth ?? false,
      isRefunded: input.isRefunded ?? false, isVoided: input.isVoided ?? false, refundedAmountMinor: 0,
    });
    return { body: JSON.stringify({ type: "TRANSACTION", obj }), query: new URLSearchParams({ hmac }), processorTxnId };
  }
}
