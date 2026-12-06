import { NextRequest, NextResponse } from "next/server";
import { requirePosCashier } from "@/server/pos/require-cashier";
import { discardHeldTicket } from "@/server/pos/held-tickets";
import { posAuthResponse, PosCashierError } from "@/server/pos/errors";
import { invalidIdResponse } from "../../../../invalid-id";

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let ctx;
  try {
    ctx = await requirePosCashier(req);
  } catch (e) {
    const authRes = posAuthResponse(e);
    if (authRes) return authRes;
    if (e instanceof PosCashierError) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    throw e;
  }
  const invalidId = invalidIdResponse({ id });
  if (invalidId) return invalidId;
  await discardHeldTicket(ctx, id);
  return NextResponse.json({ ok: true });
}
