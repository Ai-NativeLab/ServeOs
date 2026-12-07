import { PaymobGateway, peekPaymobWebhook } from "./paymob";
import { FakeGateway } from "./fake-gateway";
import { fetchTransport, type GatewayTransport } from "./transport";
import type { GatewayMethod, GatewayProvider, PaymentGateway } from "./types";
import type { SealedSecrets } from "./credentials";
import { platformUrl } from "./urls";

/**
 * Turns one tenant's connection into a `PaymentGateway`. The only place a
 * provider name becomes a class, and the only place the network transport is
 * chosen.
 */
export type GatewayConnection = {
  provider: GatewayProvider;
  secrets: SealedSecrets;
  publicKey: string;
  merchantAccountId?: string;
  integrationIds: Partial<Record<GatewayMethod, string>>;
};

let transportOverride: GatewayTransport | null = null;

/**
 * Tests drive the REAL `PaymobGateway` through a fake transport with this.
 * Refused in production so no code path can ever reroute live traffic.
 */
export function setGatewayTransportForTests(t: GatewayTransport | null): void {
  if (process.env.NODE_ENV === "production") throw new Error("gateway transport override is test-only");
  transportOverride = t;
}

/**
 * The fake provider exists for automated tests and local end-to-end runs. It is
 * never constructible in production, whatever a database row says.
 */
export function fakeProviderAllowed(): boolean {
  return process.env.NODE_ENV !== "production" && (process.env.NODE_ENV === "test" || process.env.PAYMENT_GATEWAY_FAKE === "1");
}

export function buildGateway(conn: GatewayConnection): PaymentGateway {
  if (conn.provider === "paymob") {
    return new PaymobGateway({
      credentials: { ...conn.secrets, publicKey: conn.publicKey },
      integrationIds: conn.integrationIds,
      transport: transportOverride ?? fetchTransport,
    });
  }
  if (conn.provider === "fake" && fakeProviderAllowed()) {
    return new FakeGateway({ hmacSecret: conn.secrets.hmacSecret, merchantAccountId: conn.merchantAccountId, checkoutBase: platformUrl("/api/payments/fake-checkout") });
  }
  throw new Error(`unsupported gateway provider: ${conn.provider}`);
}

/** The merchant account a callback claims, per provider — read before verification, used only to choose whose secret verifies it. */
export function peekWebhookAccount(provider: GatewayProvider, body: string): { merchantAccountId: string } {
  // Both providers speak Paymob's wire format (the fake mirrors it on purpose).
  void provider;
  return peekPaymobWebhook(body);
}
