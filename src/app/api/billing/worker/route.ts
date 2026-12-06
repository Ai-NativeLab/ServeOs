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
 * sends them. Safe to call twice: every step is idempotent.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const billing = await runSubscriptionLifecycle();
  return NextResponse.json({ billing });
}
