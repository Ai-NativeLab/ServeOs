import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { runPaymentsWorker } from "@/server/payments/gateway/worker";

export const maxDuration = 300;

/**
 * Expires unpaid online (card/wallet) orders whose payment time ran out and
 * releases their stock (#49). Same bearer as the fiscal worker. Driven every
 * 15 minutes by .github/workflows/payments-worker.yml; the shopper's order page
 * and every new web order also expire overdue orders on the spot, so this sweep
 * is what catches the ones nobody looks at.
 */
export async function GET(req: NextRequest) {
  if (!bearerMatches(req.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return NextResponse.json({ payments: await runPaymentsWorker() });
}

/** Constant-time: both sides hashed to equal length first, so neither length nor content leaks through timing. */
function bearerMatches(header: string | null, secret: string | undefined): boolean {
  if (!secret) return false;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${secret}`));
}
