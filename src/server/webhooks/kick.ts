import { after } from "next/server";
import { drainWebhookDeliveries } from "./dispatch";
import { httpsTransport } from "./transport";

/**
 * Low-latency path: after the response is sent, drain THIS tenant's due
 * deliveries. Best effort — outside a request scope (tests, scripts) `after`
 * throws and the scheduled worker (`/api/webhooks/worker`) delivers instead.
 * For a tenant with no deliveries it is one claim query.
 */
export function scheduleWebhookDrain(tenantId: string): void {
  try {
    after(async () => {
      try {
        await drainWebhookDeliveries(httpsTransport, { tenantId, limitPerTenant: 10 });
      } catch (e) {
        console.error(`[webhooks] post-response drain failed: ${e instanceof Error ? e.name : "error"}`);
      }
    });
  } catch {
    // not inside a request; the scheduled worker will deliver
  }
}
