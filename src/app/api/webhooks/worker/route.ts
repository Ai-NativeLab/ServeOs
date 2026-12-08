import { NextRequest, NextResponse } from "next/server";
import { drainWebhookDeliveries } from "@/server/webhooks/dispatch";
import { httpsTransport } from "@/server/webhooks/transport";
import { sweepRateLimitWindows } from "@/server/public-api/rate-limit";
import { sweepIdempotencyKeys } from "@/server/public-api/idempotency";
import { purgeWebhookPayloads } from "@/server/webhooks/retention";
import { flushApiPiiReads } from "@/server/public-api/pii-reads";

/**
 * Outbound webhook drain + public API housekeeping (#262), driven every 5
 * minutes by `.github/workflows/webhook-worker.yml` (Vercel Hobby refuses
 * sub-daily crons — see fiscal-worker.yml) and by a daily Vercel cron as the
 * backstop. CRON_SECRET-gated like the other workers. Public API writes and
 * storefront orders also kick a per-tenant drain right after their response,
 * so this tick is mostly retries.
 */
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // The drain is round-robin across tenants with a per-tenant budget and an
  // overall deadline well inside maxDuration, so the housekeeping below
  // always gets its turn; each step is isolated so one failure skips only itself.
  const webhooks = await drainWebhookDeliveries(httpsTransport);
  for (const [name, step] of [
    ["rate-limit sweep", () => sweepRateLimitWindows()],
    ["idempotency sweep", () => sweepIdempotencyKeys()],
    ["webhook payload purge", () => purgeWebhookPayloads()],
    ["API personal-data read audit", () => flushApiPiiReads()],
  ] as const) {
    try { await step(); } catch (e) { console.error(`[webhooks-worker] ${name} failed: ${e instanceof Error ? e.name : "error"}`); }
  }
  return NextResponse.json({ webhooks });
}
