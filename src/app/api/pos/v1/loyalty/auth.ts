import { NextResponse } from "next/server";
import { requirePosCashier, type PosCashierContext } from "@/server/pos/require-cashier";
import { posAuthResponse, PosCashierError } from "@/server/pos/errors";
import { DomainError } from "@/shared/errors";

/** The cashier behind the till, or the response that refuses the request. */
export async function tillCashier(req: Request): Promise<PosCashierContext | NextResponse> {
  try {
    return await requirePosCashier(req);
  } catch (e) {
    const authRes = posAuthResponse(e);
    if (authRes) return authRes;
    if (e instanceof PosCashierError) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    throw e;
  }
}

/** Loyalty refusals are 409 `{ code, error }`; the till shows them as final. */
export function loyaltyErrorResponse(e: unknown): NextResponse {
  if (e instanceof DomainError) return NextResponse.json({ code: e.code, error: e.messageFor("en") }, { status: 409 });
  throw e;
}
