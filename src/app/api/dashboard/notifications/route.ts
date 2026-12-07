import { NextRequest, NextResponse } from "next/server";
import { requireDashboardUser } from "@/server/auth/dashboard-context";
import { listNotifications } from "@/server/notifications/service";
import { notificationSeverityEnum, notificationTypeEnum } from "@/server/notifications/schema";
import { enumQueryParam } from "../../invalid-param";

export async function GET(req: NextRequest) {
  const ctx = await requireDashboardUser();
  const p = req.nextUrl.searchParams;
  const type = enumQueryParam(p, "type", notificationTypeEnum.enumValues);
  if (type.invalid) return type.invalid;
  const severity = enumQueryParam(p, "severity", notificationSeverityEnum.enumValues);
  if (severity.invalid) return severity.invalid;
  const result = await listNotifications(ctx.tenantId, ctx.user.id, ctx.roleKeys, {
    unread: p.get("unread") === "1",
    type: type.value,
    severity: severity.value,
  });
  return NextResponse.json(result);
}
