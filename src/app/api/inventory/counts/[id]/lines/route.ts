import { NextRequest, NextResponse } from "next/server";
import { resolveInventoryContext } from "@/app/dashboard/inventory-permission";
import { withTenant } from "@/db/with-tenant";
import { saveCountEntries } from "@/server/inventory/service";
import { webFingerprint } from "@/server/audit/fingerprint";
import { badRequest, countErrorResponse, parseCountLines, readBody } from "../../http";

/**
 * Records counted quantities on an open count. Separate from opening the count
 * because counting a stockroom happens in passes — this is the endpoint a
 * counter hits repeatedly, and re-submitting an item corrects it rather than
 * double-counting.
 *
 * Each figure is measured against the line's stored snapshot. A line may carry
 * `expectedVersion` (refused with 409 if someone else saved it since) and
 * `recount: true` (retake that line's snapshot as the figure is recorded).
 *
 * `params` is a promise and must be awaited in this Next version.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { ctx, denied } = await resolveInventoryContext("inventory:count");
  if (denied) return denied;
  const { id } = await params;
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  const lines = parseCountLines(body.lines);
  if ("error" in lines) return badRequest(lines.error);
  if (lines.length === 0) return badRequest("lines[] is required");

  try {
    await withTenant(ctx.tenantId, (tx) => saveCountEntries(tx, ctx.tenantId, id, lines, {
      actorUserId: ctx.user.id, fingerprint: webFingerprint(req),
    }));
    return NextResponse.json({ ok: true, added: lines.length }, { status: 201 });
  } catch (e) {
    return countErrorResponse(e);
  }
}
