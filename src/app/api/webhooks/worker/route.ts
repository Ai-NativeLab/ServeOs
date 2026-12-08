import { NextRequest, NextResponse } from "next/server";
import { drainWebhookDeliveries } from "@/server/webhooks/dispatch";
import { httpsTransport } from "@/server/webhooks/transport";
import { sweepRateLimitWindows } from "@/server/public-api/rate-limit";
import { sweepIdempotencyKeys } from "@/server/public-api/idempotency";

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
  const webhooks = await drainWebhookDeliveries(httpsTransport);
  await sweepRateLimitWindows();
  await sweepIdempotencyKeys();
  return NextResponse.json({ webhooks });
}
