import { NextRequest, NextResponse } from "next/server";
import { resolveInventoryContext } from "@/app/dashboard/inventory-permission";
import { withTenant } from "@/db/with-tenant";
import { cancelCount } from "@/server/inventory/service";
import { webFingerprint } from "@/server/audit/fingerprint";
import { countErrorResponse } from "../../http";

/**
 * Cancels an open count. Nothing is posted to the ledger, and the location is
 * free for a fresh count — the way out of a count started on the wrong
 * location, or one that should not be completed.
 *
 * `inventory:count`, the permission that completes a count: whoever may post a
 * count's adjustments may decline to. The cancellation is audited.
 *
 * `params` is a promise and must be awaited in this Next version.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { ctx, denied } = await resolveInventoryContext("inventory:count");
  if (denied) return denied;
  const { id } = await params;
  try {
    await withTenant(ctx.tenantId, (tx) => cancelCount(tx, ctx.tenantId, id, ctx.user.id, {
      actorUserId: ctx.user.id, fingerprint: webFingerprint(req),
    }));
    return NextResponse.json({ ok: true });
  } catch (e) {
    return countErrorResponse(e);
  }
}
