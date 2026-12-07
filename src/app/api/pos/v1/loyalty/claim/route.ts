import { NextRequest, NextResponse } from "next/server";
import { claimLoyalty } from "@/server/loyalty/claims";
import { tillCashier, loyaltyErrorResponse } from "../auth";

/**
 * The online till's "use the balance" (G13, spec §6): holds the store credit
 * and points for this sale under the wallet lock. 200 `{ claimId, credit,
 * points, pointsValue, verification }`; 409 `{ code, error }` is final. A
 * till that cannot reach this route cannot spend a balance.
 *
 * Review #3: `verification: "otp"` — a code went to the customer's WhatsApp
 * and the hold pays nothing until `claims/{id}/verify` accepts it; `"name"` —
 * no sender, so the request had to carry `nameConfirmed: true` (the cashier
 * confirmed the masked name) and stay within the merchant's per-sale cap.
 */
export async function POST(req: NextRequest) {
  const ctx = await tillCashier(req);
  if (ctx instanceof NextResponse) return ctx;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  try {
    const result = await claimLoyalty(ctx, {
      phone: typeof body.phone === "string" ? body.phone.slice(0, 32) : "",
      credit: num(body.credit), points: num(body.points), ticketTotal: num(body.ticketTotal),
      nameConfirmed: body.nameConfirmed === true,
    });
    return NextResponse.json(result);
  } catch (e) {
    return loyaltyErrorResponse(e);
  }
}
