import { NextRequest, NextResponse } from "next/server";
import { requirePosCashier, assertPermission } from "@/server/pos/require-cashier";
import { posAuthResponse, PosCashierError, PosForbiddenError } from "@/server/pos/errors";
import { buildZReport } from "@/server/analytics/pos-reports";
import { invalidIdResponse } from "../../../../invalid-id";

/** The Z report: the shift close's numbers. Operational, not paywalled. */
export async function GET(req: NextRequest) {
  let ctx;
  try {
    ctx = await requirePosCashier(req);
    assertPermission(ctx, "pos:sell");
  } catch (e) {
    const authRes = posAuthResponse(e);
    if (authRes) return authRes;
    if (e instanceof PosCashierError) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (e instanceof PosForbiddenError) return NextResponse.json({ error: e.message }, { status: 403 });
    throw e;
  }

  const shiftId = req.nextUrl.searchParams.get("shiftId") ?? undefined;
  const invalidId = invalidIdResponse({}, { shiftId: shiftId || undefined });
  if (invalidId) return invalidId;
  return NextResponse.json(await buildZReport(ctx, { shiftId }));
}
