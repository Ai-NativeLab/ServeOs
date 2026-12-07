import { NextRequest, NextResponse } from "next/server";
import { releaseLoyaltyClaim } from "@/server/loyalty/claims";
import { isUuid } from "@/lib/uuid";
import { tillCashier } from "../../../auth";

/** The cashier removed the balance or cleared the ticket (G13, spec §6). Only the holding device. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await tillCashier(req);
  if (ctx instanceof NextResponse) return ctx;
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ released: false }, { status: 404 });
  const released = await releaseLoyaltyClaim(ctx, id);
  return NextResponse.json({ released }, { status: released ? 200 : 404 });
}
