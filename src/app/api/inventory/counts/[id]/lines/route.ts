import { NextRequest, NextResponse } from "next/server";
import { resolveInventoryContext } from "@/app/dashboard/inventory-permission";
import { withTenant } from "@/db/with-tenant";
import { addCountLines } from "@/server/inventory/service";
import { InventoryConfigError } from "@/server/inventory/errors";
import { invalidIdResponse } from "../../../../invalid-id";

/**
 * Adds counted lines to an open count. Separate from opening the count because
 * counting a stockroom happens in passes — this is the endpoint a counter hits
 * repeatedly, and re-submitting an item corrects it rather than double-counting.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { ctx, denied } = await resolveInventoryContext("inventory:count");
  if (denied) return denied;
  const { id } = await params;
  const body = await req.json();
  const lines: unknown = body?.lines;
  if (!Array.isArray(lines) || lines.length === 0) {
    return NextResponse.json({ error: "lines[] is required" }, { status: 400 });
  }
  if (!lines.every((l) => l && typeof l.itemId === "string" && Number.isFinite(l.countedQty))) {
    return NextResponse.json({ error: "each line needs an itemId and a numeric countedQty" }, { status: 400 });
  }

  const invalidId = invalidIdResponse({ id, "lines.itemId": lines.map((l) => l.itemId) });
  if (invalidId) return invalidId;

  try {
    await withTenant(ctx.tenantId, (tx) => addCountLines(tx, ctx.tenantId, id, lines));
    return NextResponse.json({ ok: true, added: lines.length }, { status: 201 });
  } catch (e) {
    if (e instanceof InventoryConfigError) return NextResponse.json({ error: e.message }, { status: 400 });
    throw e;
  }
}
