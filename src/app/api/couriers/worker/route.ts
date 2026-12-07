import { NextRequest, NextResponse } from "next/server";
import { COURIER_PASS_BUDGET_MS, pollStaleShipments, reconcilePendingShipments } from "@/server/shipping/couriers/sync";

/**
 * Explicit, not the platform default (review item 5): the pass starts courier
 * calls only within COURIER_PASS_BUDGET_MS (240 s), leaving 60 s for the call
 * in flight — so the function is not killed between a courier answering and
 * the row recording it. What is not reached is picked up next tick.
 */
export const maxDuration = 300;

/**
 * The courier worker (S6, D6), CRON_SECRET-gated like the other workers and
 * driven every 30 minutes by `.github/workflows/courier-worker.yml` (Vercel
 * Hobby rejects sub-daily crons). First it resolves bookings left `pending` by
 * a send that died mid-way (cancelling orphans at the courier), then it asks
 * couriers about shipments that have heard nothing for two hours — both inside
 * one shared time budget.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  const reconciled = await reconcilePendingShipments({ budgetMs: COURIER_PASS_BUDGET_MS / 4 });
  const polled = await pollStaleShipments({ budgetMs: Math.max(0, COURIER_PASS_BUDGET_MS - (Date.now() - started)) });
  return NextResponse.json({ ...polled, reconciled });
}
