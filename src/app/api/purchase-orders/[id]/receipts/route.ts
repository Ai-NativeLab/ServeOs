import { NextRequest, NextResponse } from "next/server";
import { resolvePurchasingContext, resolvePurchasingActor } from "@/app/dashboard/purchasing-permission";
import { postReceipt } from "@/server/purchasing/receiving";
import { InvalidPoInputError, PoNotFoundError, InvalidPoTransitionError, ReceiptUomMismatchError, NoBranchError } from "@/server/purchasing/errors";
import { invalidIdResponse, rows } from "../../../invalid-id";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { ctx, denied } = await resolvePurchasingContext("purchasing:manage");
  if (denied) return denied;
  const { id } = await params;
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (!Array.isArray(body.lines) || body.lines.length === 0) {
    return NextResponse.json({ error: "lines must be a non-empty array" }, { status: 400 });
  }
  const invalidId = invalidIdResponse({ id, "lines.poLineId": rows(body.lines).map((l) => l.poLineId) });
  if (invalidId) return invalidId;
  try {
    const lines = (body.lines as unknown[]).map((l) => {
      const row = (l ?? {}) as Record<string, unknown>;
      const receivedQty = Number(row.receivedQty);
      if (!Number.isFinite(receivedQty) || receivedQty <= 0) {
        throw new InvalidPoInputError("each line needs a positive finite receivedQty");
      }
      // No unitCost: `postReceipt` values the lot from the ordered line. This
      // route used to REQUIRE one and accept 0, which valued the lot at zero.
      //
      // Reject rather than ignore. Accepting a money field and silently dropping
      // it is the same class of failure this change exists to remove — a caller
      // deliberately receiving at a price other than the ordered one would have
      // had that instruction discarded with no signal. A 400 says so.
      if (row.unitCost !== undefined) {
        throw new InvalidPoInputError(
          "unitCost is not accepted; a receipt is valued from the ordered PO line",
        );
      }
      return {
        poLineId: String(row.poLineId ?? ""),
        receivedQty,
        uom: String(row.uom ?? "") as never,
        lotCode: typeof row.lotCode === "string" ? row.lotCode : undefined,
        expiryAt: typeof row.expiryAt === "string" ? new Date(row.expiryAt) : undefined,
      };
    });
    const actor = await resolvePurchasingActor(ctx);
    const { receiptId, status } = await postReceipt(actor, id, {
      supplierDeliveryNote: typeof body.supplierDeliveryNote === "string" ? body.supplierDeliveryNote : undefined,
      note: typeof body.note === "string" ? body.note : undefined,
      lines,
    });
    return NextResponse.json({ receiptId, status }, { status: 201 });
  } catch (e) {
    if (e instanceof NoBranchError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof PoNotFoundError) return NextResponse.json({ error: e.message }, { status: 404 });
    if (e instanceof InvalidPoTransitionError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof InvalidPoInputError || e instanceof ReceiptUomMismatchError) {
      return NextResponse.json({ error: e.message }, { status: 400 });
    }
    throw e;
  }
}
