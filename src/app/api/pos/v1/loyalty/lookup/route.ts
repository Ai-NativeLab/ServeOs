import { NextRequest, NextResponse } from "next/server";
import { lookupForTill } from "@/server/loyalty/claims";
import { tillCashier } from "../auth";

/**
 * The till's "look up a customer by phone" (G13, spec §6): spendable store
 * credit and points, the programme's rules and a display name. 404 when the
 * store runs no programme or the number is unusable. Read-only.
 */
export async function GET(req: NextRequest) {
  const ctx = await tillCashier(req);
  if (ctx instanceof NextResponse) return ctx;
  const phone = (req.nextUrl.searchParams.get("phone") ?? "").slice(0, 32);
  const found = await lookupForTill(ctx.tenantId, phone);
  if (!found) return NextResponse.json({ error: "No loyalty programme or no such number", code: "loyalty_unavailable" }, { status: 404 });
  return NextResponse.json({ ...found, credit: found.creditMinor / 100 });
}
