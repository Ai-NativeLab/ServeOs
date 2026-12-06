import { NextRequest, NextResponse } from "next/server";
import { requirePosCashier, assertPermission } from "@/server/pos/require-cashier";
import { addTender, type TenderInput } from "@/server/pos/record-sale";
import { posAuthResponse, NoOpenShiftError, PosCashierError, PosForbiddenError, PosSaleError } from "@/server/pos/errors";
import { DomainError } from "@/shared/errors";
import { invalidIdResponse } from "../../../../../invalid-id";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  let ctx;
  try {
    ctx = await requirePosCashier(req);
    assertPermission(ctx, "pos:sell");
  } catch (e) {
    const authRes = posAuthResponse(e);
    if (authRes) return authRes;
    if (e instanceof PosCashierError) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (e instanceof PosForbiddenError) return NextResponse.json({ error: e.message }, { status: 403 });
    throw e;
  }

  const invalidId = invalidIdResponse({ id });
  if (invalidId) return invalidId;
  const body = (await req.json()) as Partial<TenderInput>;
  if (!body.clientPaymentId || !body.method || body.amount === undefined) {
    return NextResponse.json({ error: "Missing clientPaymentId, method, or amount" }, { status: 400 });
  }

  try {
    const receipt = await addTender(ctx, id, body as TenderInput);
    return NextResponse.json(receipt);
  } catch (e) {
    if (e instanceof NoOpenShiftError) {
      return NextResponse.json({ error: "Open a shift before taking cash" }, { status: 409 });
    }
    if (e instanceof PosSaleError) return NextResponse.json({ error: e.message }, { status: 400 });
    // e.g. payment_needs_verification: the order is legal, the till just isn't
    // where it gets settled — say so with a code the client can branch on.
    if (e instanceof DomainError) return NextResponse.json({ error: e.messageFor("en"), code: e.code }, { status: 422 });
    throw e;
  }
}
