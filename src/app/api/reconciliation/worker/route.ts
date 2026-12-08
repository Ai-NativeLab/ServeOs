import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { runScheduledDailyCloses } from "@/server/reconciliation/daily-close";

export const maxDuration = 300;

/**
 * Runs yesterday's reconciliation for every live tenant that has none yet
 * (#50), in each tenant's own time zone. Same bearer as the payments and fiscal
 * workers. Driven hourly by .github/workflows/reconciliation-worker.yml, so a
 * tenant's day is picked up within the hour after its midnight. It never closes
 * a day: an owner or manager reviews and closes it on the dashboard.
 */
export async function GET(req: NextRequest) {
  if (!bearerMatches(req.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return NextResponse.json({ reconciliation: await runScheduledDailyCloses() });
}

/** Constant-time: both sides hashed to equal length first, so neither length nor content leaks through timing. */
function bearerMatches(header: string | null, secret: string | undefined): boolean {
  if (!secret) return false;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${secret}`));
}
