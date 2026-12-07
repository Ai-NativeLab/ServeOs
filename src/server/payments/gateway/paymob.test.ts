import { describe, it, expect } from "vitest";
import { PaymobGateway, peekPaymobWebhook, isAllowedCheckoutUrl } from "./paymob";
import { signPaymobObj } from "./paymob-hmac";
import { paymobDocCallbackObj } from "./paymob-fixtures";
import { TransportError, type GatewayTransport, type TransportRequest, type TransportResponse } from "./transport";
import { WebhookSignatureError, WebhookPayloadError, GatewaySettlementUnsupportedError, GatewayPaymentStartError } from "./errors";
import type { CreatePaymentInput } from "./types";

const CREDS = { secretKey: "egy_sk_test_SECRET", publicKey: "egy_pk_test_PUBLIC", apiKey: "API_KEY_VALUE", hmacSecret: "HMAC_SECRET_VALUE" };
const SECRETS = [CREDS.secretKey, CREDS.apiKey, CREDS.hmacSecret];

/** Records every request and answers from a queue (or throws a TransportError). */
function fakeTransport(...answers: Array<TransportResponse | TransportError>) {
  const sent: TransportRequest[] = [];
  const transport: GatewayTransport = {
    async send(req) {
      sent.push(req);
      const next = answers.shift();
      if (!next) throw new Error("no more fake answers");
      if (next instanceof TransportError) throw next;
      return next;
    },
  };
  return { transport, sent };
}

function gateway(transport: GatewayTransport) {
  return new PaymobGateway({ credentials: CREDS, integrationIds: { card: "4097558", wallet: "5000001" }, transport });
}

const payment: CreatePaymentInput = {
  reference: "attempt-uuid",
  amountMinor: 12005,
  currency: "EGP",
  method: "card",
  payer: { firstName: "Mona", lastName: "Ali", email: "mona@example.com", phone: "+201001234567" },
  items: [{ name: "Order #12", amountMinor: 12005, quantity: 1 }],
  notificationUrl: "https://serveos.tech/api/payments/webhook/paymob",
  returnUrl: "https://roma.serveos.tech/order/tok",
  expiresInSeconds: 1800,
};

const intentionAnswer: TransportResponse = {
  status: 201,
  body: { id: "pi_test_abc", client_secret: "egy_csk_test_xyz", intention_order_id: 378804, status: "intended", payment_keys: [{ order_id: 378804 }] },
};

describe("PaymobGateway.createPayment", () => {
  it("POSTs the documented intention shape with the secret key as a Token header", async () => {
    const { transport, sent } = fakeTransport(intentionAnswer);
    const created = await gateway(transport).createPayment(payment);

    expect(sent).toHaveLength(1);
    const req = sent[0];
    expect(req.method).toBe("POST");
    expect(req.url).toBe("https://accept.paymob.com/v1/intention/");
    expect(req.headers.Authorization).toBe(`Token ${CREDS.secretKey}`);
    expect(req.headers["Content-Type"]).toBe("application/json");
    expect(req.body).toEqual({
      amount: 12005,
      currency: "EGP",
      payment_methods: [4097558],
      items: [{ name: "Order #12", amount: 12005, quantity: 1 }],
      billing_data: { first_name: "Mona", last_name: "Ali", email: "mona@example.com", phone_number: "+201001234567" },
      special_reference: "attempt-uuid",
      notification_url: payment.notificationUrl,
      redirection_url: payment.returnUrl,
      expiration: 1800,
    });
    expect(created).toEqual({
      gatewayOrderId: "378804",
      intentionId: "pi_test_abc",
      checkoutUrl: "https://eg.checkout.paymob.com/?publicKey=egy_pk_test_PUBLIC&clientSecret=egy_csk_test_xyz",
    });
  });

  it("uses the wallet integration id for a wallet payment", async () => {
    const { transport, sent } = fakeTransport(intentionAnswer);
    await gateway(transport).createPayment({ ...payment, method: "wallet" });
    expect((sent[0].body as { payment_methods: number[] }).payment_methods).toEqual([5000001]);
  });

  it("refuses a method with no integration id without calling Paymob", async () => {
    const { transport, sent } = fakeTransport();
    const g = new PaymobGateway({ credentials: CREDS, integrationIds: { card: "4097558" }, transport });
    await expect(g.createPayment({ ...payment, method: "wallet" })).rejects.toBeInstanceOf(GatewayPaymentStartError);
    expect(sent).toHaveLength(0);
  });

  it("refuses items that do not sum to the amount", async () => {
    const { transport } = fakeTransport();
    await expect(gateway(transport).createPayment({ ...payment, items: [{ name: "x", amountMinor: 1, quantity: 1 }] })).rejects.toThrow();
  });

  it("maps a 4xx to declined and a 5xx, timeout or garbage to unknown — never leaking a key", async () => {
    const cases: Array<[TransportResponse | TransportError, "declined" | "unknown"]> = [
      [{ status: 404, body: { detail: `Integration ID/Name does not exist ${CREDS.secretKey}` } }, "declined"],
      [{ status: 500, body: null }, "unknown"],
      [new TransportError("timeout"), "unknown"],
      [{ status: 201, body: { id: "pi" } }, "unknown"],
    ];
    for (const [answer, outcome] of cases) {
      const { transport } = fakeTransport(answer);
      const err = await gateway(transport).createPayment(payment).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GatewayPaymentStartError);
      expect((err as GatewayPaymentStartError).outcome).toBe(outcome);
      for (const s of SECRETS) expect(String((err as Error).message)).not.toContain(s);
    }
  });
});

describe("PaymobGateway refund / void / capture", () => {
  it("refunds through the documented endpoint and reads the new transaction id", async () => {
    const { transport, sent } = fakeTransport({ status: 201, body: { id: 555, success: true, pending: false, is_refund: true } });
    const result = await gateway(transport).refund({ processorTxnId: "192036465", amountMinor: 5000 });
    expect(sent[0].url).toBe("https://accept.paymob.com/api/acceptance/void_refund/refund");
    expect(sent[0].headers.Authorization).toBe(`Token ${CREDS.secretKey}`);
    expect(sent[0].body).toEqual({ transaction_id: 192036465, amount_cents: 5000 });
    expect(result).toEqual({ outcome: "succeeded", processorTxnId: "555" });
  });

  it("voids and captures through their documented endpoints", async () => {
    const v = fakeTransport({ status: 200, body: { id: 556, success: true, pending: false } });
    expect(await gateway(v.transport).void({ processorTxnId: "192036465" })).toEqual({ outcome: "succeeded", processorTxnId: "556" });
    expect(v.sent[0].url).toBe("https://accept.paymob.com/api/acceptance/void_refund/void");
    expect(v.sent[0].body).toEqual({ transaction_id: 192036465 });

    const c = fakeTransport({ status: 200, body: { id: 557, success: true, pending: false } });
    expect(await gateway(c.transport).capture({ processorTxnId: "192036465", amountMinor: 100 })).toEqual({ outcome: "succeeded", processorTxnId: "557" });
    expect(c.sent[0].url).toBe("https://accept.paymob.com/api/acceptance/capture");
    expect(c.sent[0].body).toEqual({ transaction_id: 192036465, amount_cents: 100 });
  });

  it("treats a 4xx or success:false as declined and anything uncertain as unknown", async () => {
    const cases: Array<[TransportResponse | TransportError, "declined" | "unknown"]> = [
      [{ status: 400, body: { message: "Requested Refund Amount is greater than the maximum refund amount permissible" } }, "declined"],
      [{ status: 200, body: { id: 1, success: false, pending: false } }, "declined"],
      [{ status: 200, body: { id: 1, success: true, pending: true } }, "unknown"],
      [{ status: 502, body: null }, "unknown"],
      [new TransportError("network"), "unknown"],
      [{ status: 200, body: "not json" }, "unknown"],
    ];
    for (const [answer, outcome] of cases) {
      const { transport } = fakeTransport(answer);
      const r = await gateway(transport).refund({ processorTxnId: "1", amountMinor: 1 });
      expect(r.outcome).toBe(outcome);
      for (const s of SECRETS) expect(JSON.stringify(r)).not.toContain(s);
    }
  });

  it("refuses a non-numeric transaction id without calling Paymob", async () => {
    const { transport, sent } = fakeTransport();
    const r = await gateway(transport).refund({ processorTxnId: "abc", amountMinor: 1 });
    expect(r.outcome).toBe("declined");
    expect(sent).toHaveLength(0);
  });
});

describe("PaymobGateway.testConnection", () => {
  it("asks for an auth token with the API key and returns the merchant profile id", async () => {
    const { transport, sent } = fakeTransport({ status: 201, body: { token: "tok", profile: { id: 164295, profile_type: "Merchant" } } });
    expect(await gateway(transport).testConnection()).toEqual({ ok: true, merchantAccountId: "164295" });
    expect(sent[0].url).toBe("https://accept.paymob.com/api/auth/tokens");
    expect(sent[0].body).toEqual({ api_key: CREDS.apiKey });
  });

  it("reports unauthorized, unreachable and unexpected answers", async () => {
    expect(await gateway(fakeTransport({ status: 401, body: {} }).transport).testConnection()).toEqual({ ok: false, reason: "unauthorized" });
    expect(await gateway(fakeTransport({ status: 403, body: {} }).transport).testConnection()).toEqual({ ok: false, reason: "unauthorized" });
    expect(await gateway(fakeTransport(new TransportError("timeout")).transport).testConnection()).toEqual({ ok: false, reason: "unreachable" });
    expect(await gateway(fakeTransport({ status: 503, body: null }).transport).testConnection()).toEqual({ ok: false, reason: "unreachable" });
    expect(await gateway(fakeTransport({ status: 201, body: { token: "t" } }).transport).testConnection()).toEqual({ ok: false, reason: "unexpected_response" });
  });
});

describe("PaymobGateway.parseWebhook", () => {
  const obj = paymobDocCallbackObj();
  const body = JSON.stringify({ type: "TRANSACTION", obj });
  const hmac = signPaymobObj(obj, CREDS.hmacSecret);
  const g = gateway(fakeTransport().transport);

  it("verifies and normalizes a successful payment", () => {
    const parsed = g.parseWebhook({ body, query: new URLSearchParams({ hmac }) });
    expect(parsed).toEqual({
      eventKey: `192036465:${hmac}`,
      kind: "payment",
      processorTxnId: "192036465",
      gatewayOrderId: "217503754",
      merchantAccountId: "164295",
      amountMinor: 100000,
      currency: "EGP",
      status: "succeeded",
      isLive: false,
      integrationId: "4097558",
      meta: { sourceType: "card", sourceSubType: "MasterCard", last4: "2346", merchantCommissionMinor: 0 },
    });
  });

  it("throws WebhookSignatureError on a missing, wrong or tampered signature", () => {
    expect(() => g.parseWebhook({ body, query: new URLSearchParams() })).toThrow(WebhookSignatureError);
    expect(() => g.parseWebhook({ body, query: new URLSearchParams({ hmac: "0".repeat(128) }) })).toThrow(WebhookSignatureError);
    const tampered = JSON.stringify({ type: "TRANSACTION", obj: { ...obj, amount_cents: 1 } });
    expect(() => g.parseWebhook({ body: tampered, query: new URLSearchParams({ hmac }) })).toThrow(WebhookSignatureError);
  });

  it("classifies declined, pending, auth-only, reversal and child transactions", () => {
    const parse = (o: Record<string, unknown>) =>
      g.parseWebhook({ body: JSON.stringify({ type: "TRANSACTION", obj: o }), query: new URLSearchParams({ hmac: signPaymobObj(o, CREDS.hmacSecret) }) });
    expect(parse({ ...obj, success: false }).status).toBe("failed");
    expect(parse({ ...obj, success: false, pending: true }).status).toBe("pending");
    expect(parse({ ...obj, is_auth: true }).status).toBe("authorized");
    expect(parse({ ...obj, is_refunded: true }).kind).toBe("reversal");
    expect(parse({ ...obj, is_voided: true }).kind).toBe("reversal");
    expect(parse({ ...obj, has_parent_transaction: true }).kind).toBe("child");
    expect(parse({ ...obj, is_live: true }).isLive).toBe(true);
  });

  it("throws WebhookPayloadError on bodies that are not a transaction callback", () => {
    for (const bad of ["", "nope", JSON.stringify({ type: "TOKEN", obj }), JSON.stringify({ type: "TRANSACTION" })]) {
      expect(() => g.parseWebhook({ body: bad, query: new URLSearchParams({ hmac }) })).toThrow(WebhookPayloadError);
    }
  });

  it("verifies BEFORE trusting any field, and only then rejects a signed-but-malformed amount", () => {
    const badAmount = { ...obj, amount_cents: "x" };
    expect(() => g.parseWebhook({ body: JSON.stringify({ type: "TRANSACTION", obj: badAmount }), query: new URLSearchParams({ hmac }) })).toThrow(WebhookSignatureError);
    const signedBad = signPaymobObj(badAmount, CREDS.hmacSecret);
    expect(() => g.parseWebhook({ body: JSON.stringify({ type: "TRANSACTION", obj: badAmount }), query: new URLSearchParams({ hmac: signedBad }) })).toThrow(WebhookPayloadError);
  });
});

describe("peekPaymobWebhook", () => {
  it("extracts the merchant profile id before any secret is known", () => {
    expect(peekPaymobWebhook(JSON.stringify({ type: "TRANSACTION", obj: paymobDocCallbackObj() }))).toEqual({ merchantAccountId: "164295" });
    expect(() => peekPaymobWebhook("{}")).toThrow(WebhookPayloadError);
    expect(() => peekPaymobWebhook(JSON.stringify({ type: "TRANSACTION", obj: { profile_id: { $ne: 1 } } }))).toThrow(WebhookPayloadError);
  });
});

describe("misc", () => {
  it("has no settlement API to call", async () => {
    await expect(gateway(fakeTransport().transport).fetchSettlement({ from: new Date(), to: new Date() })).rejects.toBeInstanceOf(GatewaySettlementUnsupportedError);
  });

  it("only allows https checkout URLs on Paymob's checkout hosts", () => {
    expect(isAllowedCheckoutUrl("https://eg.checkout.paymob.com/?publicKey=a&clientSecret=b")).toBe(true);
    expect(isAllowedCheckoutUrl("https://accept.paymob.com/unifiedcheckout/?publicKey=a")).toBe(true);
    expect(isAllowedCheckoutUrl("http://eg.checkout.paymob.com/")).toBe(false);
    expect(isAllowedCheckoutUrl("https://eg.checkout.paymob.com.evil.example/")).toBe(false);
    expect(isAllowedCheckoutUrl("javascript:alert(1)")).toBe(false);
  });
});

/** The documented by-transaction-id inquiry sample's fields (transaction-inquiry-apis/.../by-transaction-id.md), trimmed. */
const inquirySample = {
  id: 477136036, pending: false, amount_cents: 10000, success: true, is_auth: false, is_capture: false, is_standalone_payment: true,
  is_voided: false, is_refunded: false, is_3d_secure: true, integration_id: 4723313, has_parent_transaction: false,
  order: { id: 544056382, amount_cents: 10000, currency: "EGP", payment_status: "PAID", merchant: { id: 992246 } },
  created_at: "2026-06-11T15:01:10.019751", currency: "EGP", is_live: false, refunded_amount_cents: 0, owner: 1833910,
  source_data: { pan: "2346", type: "card", sub_type: "MasterCard" }, data: { message: "Approved" }, parent_transaction: null,
};

describe("PaymobGateway.inquireTransaction (#49 review)", () => {
  it("gets an auth token with the API key, then GETs the transaction with it as a Bearer token", async () => {
    const { transport, sent } = fakeTransport({ status: 201, body: { token: "auth-tok", profile: { id: 1 } } }, { status: 200, body: inquirySample });
    const r = await gateway(transport).inquireTransaction({ processorTxnId: "477136036" });
    expect(sent[0]).toMatchObject({ method: "POST", url: "https://accept.paymob.com/api/auth/tokens", body: { api_key: CREDS.apiKey } });
    expect(sent[1]).toMatchObject({ method: "GET", url: "https://accept.paymob.com/api/acceptance/transactions/477136036" });
    expect(sent[1].headers.Authorization).toBe("Bearer auth-tok");
    expect(sent[1].body).toBeUndefined();
    expect(r).toEqual({
      outcome: "found",
      txn: {
        processorTxnId: "477136036", gatewayOrderId: "544056382", amountMinor: 10000, currency: "EGP", success: true, pending: false,
        isLive: false, isAuth: false, isRefunded: false, isVoided: false, refundedAmountMinor: 0,
      },
    });
  });

  it("reads 404 as not found and anything uncertain as unreachable, never leaking a key", async () => {
    const tok = { status: 201, body: { token: "t", profile: { id: 1 } } };
    const cases: Array<[Array<TransportResponse | TransportError>, string]> = [
      [[tok, { status: 404, body: { detail: "Not found." } }], "not_found"],
      [[tok, new TransportError("timeout")], "unreachable"],
      [[tok, { status: 500, body: null }], "unreachable"],
      [[tok, { status: 200, body: { ...inquirySample, id: 1 } }], "unreachable"], // answered for a different transaction
      [[tok, { status: 200, body: { ...inquirySample, amount_cents: "100" } }], "unreachable"],
      [[{ status: 401, body: {} }], "unreachable"],
      [[new TransportError("network")], "unreachable"],
    ];
    for (const [answers, outcome] of cases) {
      const r = await gateway(fakeTransport(...answers).transport).inquireTransaction({ processorTxnId: "477136036" });
      expect(r.outcome).toBe(outcome);
      for (const s of SECRETS) expect(JSON.stringify(r)).not.toContain(s);
    }
  });

  it("refuses a non-numeric transaction id without calling Paymob", async () => {
    const { transport, sent } = fakeTransport();
    expect((await gateway(transport).inquireTransaction({ processorTxnId: "../x" })).outcome).toBe("not_found");
    expect(sent).toHaveLength(0);
  });
});
