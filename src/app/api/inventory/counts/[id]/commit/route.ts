import { NextRequest, NextResponse } from "next/server";
import { resolveInventoryContext } from "@/app/dashboard/inventory-permission";
import { withTenant } from "@/db/with-tenant";
import { isUuid } from "@/lib/uuid";
import { completeCount } from "@/server/inventory/service";
import { webFingerprint } from "@/server/audit/fingerprint";
import { badRequest, countErrorResponse } from "../../http";

/**
 * Commits a count: `count` ledger rows for each discrepant line, in a single
 * transaction, then the count is closed. Committing twice is a 409 rather than
 * a second posting.
 *
 * If stock has moved since a counted line's snapshot the commit is refused with
 * 409 and the lines concerned. Recount them (`recount: true` on the lines
 * route), or accept each movement by sending it back in
 * `acknowledgedMovements: [{ itemId, movementQty }]`.
 *
 * `params` is a promise and must be awaited in this Next version.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { ctx, denied } = await resolveInventoryContext("inventory:count");
  if (denied) return denied;
  const { id } = await params;

  // The body is optional: a commit with nothing to acknowledge sends none.
  const body = await req.json().catch(() => null) as { acknowledgedMovements?: unknown } | null;
  const raw = body?.acknowledgedMovements ?? [];
  if (!Array.isArray(raw) || !raw.every((a) => isUuid(a?.itemId) && Number.isFinite(a?.movementQty))) {
    return badRequest("acknowledgedMovements must be a list of { itemId, movementQty }");
  }
  const acknowledgedMovements = raw.map((a) => ({ itemId: a.itemId as string, movementQty: a.movementQty as number }));

  try {
    await withTenant(ctx.tenantId, (tx) => completeCount(tx, ctx.tenantId, id, [], ctx.user.id, {
      actorUserId: ctx.user.id, fingerprint: webFingerprint(req),
    }, { acknowledgedMovements }));
    return NextResponse.json({ ok: true });
  } catch (e) {
    return countErrorResponse(e);
  }
}
