import { NextRequest, NextResponse } from "next/server";
import { sweepExpiredOnlinePayments } from "@/server/payments/gateway/expiry";

export const maxDuration = 300;

/**
 * Expires unpaid online (card/wallet) orders whose payment time ran out and
 * releases their stock (#49). Same bearer as the fiscal worker. Driven every
 * 15 minutes by .github/workflows/payments-worker.yml; the shopper's order page
 * and every new web order also expire overdue orders on the spot, so this sweep
 * is what catches the ones nobody looks at.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return NextResponse.json({ payments: await sweepExpiredOnlinePayments() });
}
