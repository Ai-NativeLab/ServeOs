import { NextRequest, NextResponse } from "next/server";
import { verifyLoyaltyClaim } from "@/server/loyalty/claims";
import { isUuid } from "@/lib/uuid";
import { tillCashier } from "../../../auth";

/**
 * The customer read the WhatsApp code back to the cashier (G13 review #3).
 * 200 `{ ok: true }` — the hold may now pay; 409 `{ ok: false, reason }` with
 * `wrong_code` | `expired` | `locked` (too many tries: the hold was released)
 * | `not_found`. Only the holding device.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await tillCashier(req);
  if (ctx instanceof NextResponse) return ctx;
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ ok: false, reason: "not_found" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { code?: unknown };
  const code = typeof body.code === "string" ? body.code.slice(0, 12) : "";
  const result = await verifyLoyaltyClaim(ctx, id, code);
  return NextResponse.json(result, { status: result.ok ? 200 : 409 });
}
