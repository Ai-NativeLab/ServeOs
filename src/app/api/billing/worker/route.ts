import { NextRequest, NextResponse } from "next/server";
import { runSubscriptionLifecycle } from "@/server/subscription/lifecycle";

export const maxDuration = 300;

/**
 * The subscription lifecycle job: reminders before a trial or paid period ends,
 * expired trials and unpaid renewals → past_due, past_due → suspended after the
 * grace period. Rules and wording live in `server/subscription/lifecycle.ts`.
 *
 * SCHEDULING: `.github/workflows/billing-worker.yml`, once a day (needs repo
 * variable BILLING_WORKER_URL + secret CRON_SECRET). Not in vercel.json — see
 * that workflow for why. CRON_SECRET-gated exactly like the other workers:
 * anything but `Authorization: Bearer ${CRON_SECRET}` is 401, and an unset
 * secret closes the route rather than opening it.
 *
 * It only QUEUES emails (the notification outbox); `/api/notifications/worker`
 * sends them. Safe to call twice, or twice at once: each notice is sent once
 * per (subscription, kind, period) — see `sendNoticeOnce`.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const billing = await runSubscriptionLifecycle();
  // A subscription that failed is rolled back on its own and retried by the
  // next run — but it must not pass for a clean run. Non-200 fails the
  // workflow's `curl --fail-with-body`, which is how anyone finds out.
  if (billing.errors > 0) {
    return NextResponse.json(
      { error: `${billing.errors} subscription(s) failed; see the server log`, billing },
      { status: 500 },
    );
  }
  return NextResponse.json({ billing });
}
