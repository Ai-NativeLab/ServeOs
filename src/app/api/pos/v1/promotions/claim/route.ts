import { NextRequest, NextResponse } from "next/server";
import { requirePosCashier } from "@/server/pos/require-cashier";
import { posAuthResponse, PosCashierError } from "@/server/pos/errors";
import { claimCouponUse, CouponRejectedError } from "@/server/promotions";

/**
 * The online till's "Apply code" (review #1): checks the coupon is live for
 * the POS at this device's branch and holds one use for this device until the
 * sale syncs (`claimCouponUse`). 200 `{ claimId, expiresAt, rule }`; a code
 * that cannot apply is 409 `{ code: "coupon_<reason>", error }` and the till
 * refuses it. A till that cannot reach this route falls back to its cached
 * counts (offline rules, spec §9).
 */
export async function POST(req: NextRequest) {
  let ctx;
  try {
    ctx = await requirePosCashier(req);
  } catch (e) {
    const authRes = posAuthResponse(e);
    if (authRes) return authRes;
    if (e instanceof PosCashierError) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    throw e;
  }

  const body = (await req.json().catch(() => ({}))) as { code?: unknown };
  const code = typeof body.code === "string" ? body.code.slice(0, 64) : "";
  const result = await claimCouponUse(ctx, code);
  if (!result.ok) {
    const err = new CouponRejectedError(result.reason);
    return NextResponse.json({ code: err.code, error: err.messageFor("en") }, { status: 409 });
  }
  return NextResponse.json({ claimId: result.claimId, expiresAt: result.expiresAt.toISOString(), rule: { ...result.rule, branchIds: null } });
}
