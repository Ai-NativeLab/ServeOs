import { NextRequest, NextResponse } from "next/server";
import { resolveInventoryContext } from "@/app/dashboard/inventory-permission";
import { withTenant } from "@/db/with-tenant";
import { isUuid } from "@/lib/uuid";
import { listCounts } from "@/server/inventory/read";
import { openCount } from "@/server/inventory/service";
import { webFingerprint } from "@/server/audit/fingerprint";
import type { StockCount } from "@/server/inventory/schema";
import { badRequest, countErrorResponse, parseCountLines, readBody } from "./http";

export async function GET(req: NextRequest) {
  const { ctx, denied } = await resolveInventoryContext("inventory:view");
  if (denied) return denied;
  const p = req.nextUrl.searchParams;
  return NextResponse.json(await listCounts(ctx.tenantId, {
    status: (p.get("status") as StockCount["status"]) ?? undefined,
    limit: p.get("limit") ? Number(p.get("limit")) : undefined,
  }));
}

/**
 * Opens a count and snapshots every active item's system quantity at the
 * location at that moment, so the variance posted on commit is measured against
 * what the system believed when counting started. `inventory:count` is enough:
 * staff count, managers reconfigure.
 *
 * A location holds one open count. Opening a second answers **200** with the
 * one already running (`resumed: true`) instead of **201** with a new one.
 */
export async function POST(req: NextRequest) {
  const { ctx, denied } = await resolveInventoryContext("inventory:count");
  if (denied) return denied;
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  if (!isUuid(body.branchId) || !isUuid(body.locationId)) {
    return badRequest("branchId and locationId are required and must be uuids");
  }
  const { branchId, locationId } = body;
  const lines = parseCountLines(body.lines ?? []);
  if ("error" in lines) return badRequest(lines.error);

  try {
    const count = await withTenant(ctx.tenantId, (tx) => openCount(tx, {
      tenantId: ctx.tenantId, branchId, locationId, startedByUserId: ctx.user.id, lines,
    }, { actorUserId: ctx.user.id, fingerprint: webFingerprint(req) }));
    return NextResponse.json(count, { status: count.resumed ? 200 : 201 });
  } catch (e) {
    return countErrorResponse(e);
  }
}
