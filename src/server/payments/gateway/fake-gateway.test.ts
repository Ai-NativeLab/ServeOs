import { describe, it, expect } from "vitest";
import { FakeGateway } from "./fake-gateway";
import { WebhookSignatureError, GatewayPaymentStartError } from "./errors";
import type { PaymentGateway } from "./types";

describe("FakeGateway", () => {
  it("satisfies the PaymentGateway contract with no network", async () => {
    const g: PaymentGateway = new FakeGateway();
    const created = await g.createPayment({
      reference: "r", amountMinor: 100, currency: "EGP", method: "card",
      payer: { firstName: "a", lastName: "b", email: "a@b.co", phone: "0100" },
      items: [{ name: "x", amountMinor: 100, quantity: 1 }],
      notificationUrl: "https://x/n", returnUrl: "https://x/r", expiresInSeconds: 60,
    });
    expect(created.gatewayOrderId).toMatch(/^\d+$/);
    expect((await g.refund({ processorTxnId: "1", amountMinor: 1 })).outcome).toBe("succeeded");
    expect(await g.testConnection()).toEqual({ ok: true, merchantAccountId: "900001" });
  });

  it("signs callbacks that its own parseWebhook accepts, and rejects a foreign signature", () => {
    const g = new FakeGateway();
    const cb = g.callback({ gatewayOrderId: "77", amountMinor: 500 });
    const parsed = g.parseWebhook(cb);
    expect(parsed).toMatchObject({ gatewayOrderId: "77", amountMinor: 500, status: "succeeded", kind: "payment", merchantAccountId: "900001" });
    const other = new FakeGateway({ hmacSecret: "different" });
    expect(() => other.parseWebhook(cb)).toThrow(WebhookSignatureError);
  });

  it("can be told to fail starts and actions", async () => {
    const g = new FakeGateway({ start: "unknown", action: "declined" });
    await expect(g.createPayment({} as never)).rejects.toBeInstanceOf(GatewayPaymentStartError);
    expect((await g.void({ processorTxnId: "1" })).outcome).toBe("declined");
  });
});

describe("FakeGateway.inquireTransaction (#49 review)", () => {
  it("answers from what its callbacks reported, and reflects a refund it made", async () => {
    const g = new FakeGateway();
    const cb = g.callback({ gatewayOrderId: "4242", amountMinor: 1500, isLive: true });
    expect(await g.inquireTransaction({ processorTxnId: cb.processorTxnId })).toMatchObject({
      outcome: "found", txn: { processorTxnId: cb.processorTxnId, gatewayOrderId: "4242", amountMinor: 1500, success: true, isLive: true, refundedAmountMinor: 0 },
    });
    await g.refund({ processorTxnId: cb.processorTxnId, amountMinor: 500 });
    expect(await g.inquireTransaction({ processorTxnId: cb.processorTxnId })).toMatchObject({ outcome: "found", txn: { isRefunded: true, refundedAmountMinor: 500 } });
    expect(await g.inquireTransaction({ processorTxnId: "1" })).toEqual({ outcome: "not_found" });
    expect((await new FakeGateway({ inquiry: "unreachable" }).inquireTransaction({ processorTxnId: cb.processorTxnId })).outcome).toBe("unreachable");
  });
});
