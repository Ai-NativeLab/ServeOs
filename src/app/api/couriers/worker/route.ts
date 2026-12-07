import { NextRequest, NextResponse } from "next/server";
import { pollStaleShipments } from "@/server/shipping/couriers/sync";

/**
 * The courier polling fallback (S6, D6), CRON_SECRET-gated like the other
 * workers and driven every 30 minutes by `.github/workflows/courier-worker.yml`
 * (Vercel Hobby rejects sub-daily crons). Asks couriers about shipments that
 * have heard nothing for two hours.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return NextResponse.json(await pollStaleShipments());
}
