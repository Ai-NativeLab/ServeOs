import { NextRequest, NextResponse } from "next/server";
import { activeEmailProvider } from "@/server/email";
import { drainOutbox } from "@/server/notifications/worker";
import { drainWhatsappStatus } from "@/server/whatsapp/status-worker";
import { CloudApiProvider } from "@/server/whatsapp/cloud-api-provider";
import { drainCampaigns } from "@/server/messaging/campaign-worker";

/**
 * Explicit, not the platform default. The WhatsApp drain stops claiming new
 * work after 200s (`DEFAULT_BUDGET_MS`) and never sends a row whose lease is
 * within a minute of expiring, so a pass winds down well inside this limit
 * instead of being killed between Meta accepting a message and the row
 * recording that it did. The workflow's own request timeout (280s) sits under
 * it too.
 */
export const maxDuration = 300;

// SCHEDULING. ONE caller: .github/workflows/notifications-worker.yml, every
// 5 minutes (needs repo variable NOTIFICATIONS_WORKER_URL + secret
// CRON_SECRET). There is deliberately NO vercel.json entry for this route any
// more. It used to ride a single daily cron (03:00) because the Vercel Hobby
// plan rejects sub-daily crons at deploy time — which meant an "order
// confirmed" WhatsApp message could leave a day late, by which time Meta's
// 24-hour window had usually closed and it was skipped instead. If the
// workflow is not running, NOTHING drains the email outbox or the WhatsApp
// status queue: the workflow fails loudly when unconfigured for that reason.

/**
 * The notifications drain: transactional email and WhatsApp order-status
 * messages, one tick for both. CRON_SECRET-gated — the workflow sends
 * `Authorization: Bearer ${CRON_SECRET}`; anything else is 401. Anyone
 * triggering it early only makes queued messages leave sooner, but the gate
 * stays, because an open endpoint invites hammering the providers.
 *
 * SAFE TO CALL REPEATEDLY AND CONCURRENTLY. Both drains claim rows with
 * FOR UPDATE SKIP LOCKED under a lease, so a late scheduled run overlapping a
 * manual dispatch never sends a message twice, and a call with nothing queued
 * does nothing.
 *
 * THE TWO DRAINS ARE INDEPENDENT. They run side by side and neither's failure
 * stops the other: a Resend outage must not hold back order-status messages,
 * nor the reverse. A drain that throws is logged and reported as
 * `{ error: "drain failed" }` with a 500, so the workflow run goes red instead
 * of a broken outbox passing for an empty one.
 *
 * (The ETA fiscal drain has its own route and schedule: `/api/fiscal/worker`.)
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Each drain is built inside its own async wrapper, so a provider that
  // throws while being constructed is that drain's failure, not the route's.
  // #229: marketing campaigns ride the same tick, independent of both: a store
  // with no campaign is untouched, and a campaign failure never holds back an
  // order update.
  const [email, whatsapp, campaigns] = await Promise.allSettled([
    (async () => drainOutbox(activeEmailProvider()))(),
    (async () => drainWhatsappStatus(new CloudApiProvider()))(),
    (async () => drainCampaigns({ email: activeEmailProvider(), whatsapp: new CloudApiProvider() }))(),
  ]);

  const report = (name: string, r: PromiseSettledResult<unknown>) => {
    if (r.status === "fulfilled") return r.value;
    console.error(`notifications worker: ${name} drain failed`, r.reason);
    return { error: "drain failed" };
  };
  const body = { email: report("email", email), whatsapp: report("whatsapp", whatsapp), campaigns: report("campaigns", campaigns) };
  const failed = email.status === "rejected" || whatsapp.status === "rejected" || campaigns.status === "rejected";
  return NextResponse.json(body, { status: failed ? 500 : 200 });
}
