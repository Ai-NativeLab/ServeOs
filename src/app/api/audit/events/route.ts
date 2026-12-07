import { NextRequest, NextResponse } from "next/server";
import { requireAuditPermission } from "@/app/dashboard/audit-permission";
import { UnauthorizedError } from "@/server/rbac/authorize";
import { listAuditEvents } from "@/server/audit/read";
import { invalidIdResponse } from "../../invalid-id";
import { enumQueryParam, dateQueryParam } from "../../invalid-param";
import { auditActorTypeEnum } from "@/server/audit/schema";

export async function GET(req: NextRequest) {
  let ctx;
  try {
    ctx = await requireAuditPermission();
  } catch (e) {
    if (e instanceof UnauthorizedError) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    throw e; // requireDashboardUser redirects unauthenticated users
  }
  const p = req.nextUrl.searchParams;
  const invalidId = invalidIdResponse({}, { actorUserId: p.get("actorUserId") || undefined });
  if (invalidId) return invalidId;
  const actorType = enumQueryParam(p, "actorType", auditActorTypeEnum.enumValues);
  if (actorType.invalid) return actorType.invalid;
  const from = dateQueryParam(p, "from");
  if (from.invalid) return from.invalid;
  const to = dateQueryParam(p, "to");
  if (to.invalid) return to.invalid;
  const events = await listAuditEvents(ctx.tenantId, {
    action: p.get("action") ?? undefined,
    entityType: p.get("entityType") ?? undefined,
    entityId: p.get("entityId") ?? undefined,
    actorUserId: p.get("actorUserId") ?? undefined,
    actorType: actorType.value,
    from: from.value,
    to: to.value,
    limit: p.get("limit") ? Number(p.get("limit")) : undefined,
  });
  return NextResponse.json(events);
}
