import { NextRequest, NextResponse } from "next/server";
import { drainTrackingOutbox } from "@/server/tracking/relay";
import { activeRelayProviders } from "@/server/tracking/providers";

/**
 * G1: the server-side purchase relay's retry drain, every five minutes.
 *
 * SCHEDULING. `.github/workflows/tracking-worker.yml` calls this route every
 * five minutes (Vercel Hobby rejects sub-daily crons — see
 * `/api/fiscal/worker`); `/api/notifications/worker` keeps a daily drain as the
 * backstop, and a web order drains its own tenant with `after()`. The relay's
 * backoff (`relayBackoffMs`: 2, 4, 8 … minutes) is sized for this cadence.
 *
 * CRON_SECRET-gated like the other workers: `Authorization: Bearer
 * ${CRON_SECRET}`, anything else (or an unset secret) is 401. Only the error's
 * name is logged — never a payload or a token.
 */
export const maxDuration = 120;

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const tracking = await drainTrackingOutbox(activeRelayProviders());
    return NextResponse.json({ tracking });
  } catch (error) {
    console.error("tracking relay drain failed", { error: error instanceof Error ? error.name : "unknown" });
    return NextResponse.json({ error: "drain_failed" }, { status: 500 });
  }
}
