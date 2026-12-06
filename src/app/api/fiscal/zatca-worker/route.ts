import { NextRequest, NextResponse } from "next/server";
import { drainZatcaSubmissions, ZATCA_DRAIN_BUDGET_MS } from "@/server/fiscal/zatca/zatca-worker";

/**
 * Explicit, not the platform default. The drain's own budget
 * (`ZATCA_DRAIN_BUDGET_MS`, 240 s) stops it starting work 60 s before this
 * limit — one ZATCA call's timeout plus the writes that record its answer — so
 * an in-flight report finishes instead of being killed between ZATCA accepting
 * a document and the row saying so.
 */
export const maxDuration = 300;

/**
 * The ZATCA (Saudi Arabia) submission drain — ITS OWN ROUTE, ITS OWN SCHEDULE,
 * ITS OWN TIME BUDGET.
 *
 * It does not ride `/api/fiscal/worker`. That route's ETA drain is itself
 * budgeted to 240 of the function's 300 seconds; a second drain queued behind
 * it would inherit whatever was left — often nothing — and a slow ETA would
 * silently starve every Saudi tenant of its 24-hour reporting window (and the
 * reverse, had the order been the other way round). Two functions cannot starve
 * each other.
 *
 * SCHEDULING mirrors the ETA worker and for the same reason (see the note on
 * `/api/fiscal/worker`): `.github/workflows/zatca-worker.yml` is the real
 * cadence, every 15 minutes (repo variable ZATCA_WORKER_URL + secret
 * CRON_SECRET); `vercel.json` carries a daily safety-net entry only, because
 * the Hobby plan rejects sub-daily crons. GO-LIVE GATE: no Saudi tenant goes
 * live until that workflow is confirmed running against production.
 *
 * CRON_SECRET-gated exactly like the other workers: anything without
 * `Authorization: Bearer ${CRON_SECRET}` is 401, and an unset secret is closed.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const zatca = await drainZatcaSubmissions({ budgetMs: ZATCA_DRAIN_BUDGET_MS });
  return NextResponse.json({ zatca });
}
