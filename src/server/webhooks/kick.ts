import { after } from "next/server";
import { drainWebhookDeliveries } from "./dispatch";
import { httpsTransport, type WebhookTransport } from "./transport";

/**
 * The post-response budget: a few deliveries for one tenant, never long
 * enough to matter to the function that served the request. Anything left is
 * the scheduled worker's.
 */
export const KICK_DRAIN = { limitPerTenant: 5, perTenantBudgetMs: 15_000, deadlineMs: 25_000 } as const;

/** One short, tenant-only drain (what `scheduleWebhookDrain` runs after the response). */
export async function kickWebhookDrain(
  tenantId: string, transport: WebhookTransport = httpsTransport, clock?: () => number,
): Promise<void> {
  await drainWebhookDeliveries(transport, { tenantId, ...KICK_DRAIN, clock });
}

/**
 * Low-latency path: after the response is sent, drain THIS tenant's due
 * deliveries within KICK_DRAIN. Best effort — outside a request scope (tests,
 * scripts) `after` throws and the scheduled worker (`/api/webhooks/worker`)
 * delivers instead. For a tenant with no deliveries it is one claim query.
 */
export function scheduleWebhookDrain(tenantId: string): void {
  try {
    after(async () => {
      try {
        await kickWebhookDrain(tenantId);
      } catch (e) {
        console.error(`[webhooks] post-response drain failed: ${e instanceof Error ? e.name : "error"}`);
      }
    });
  } catch {
    // not inside a request; the scheduled worker will deliver
  }
}
