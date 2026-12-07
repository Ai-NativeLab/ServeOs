import { NextResponse, type NextRequest } from "next/server";
import { requireOrdersPermission } from "@/app/dashboard/orders-permission";
import { listOrderRows } from "@/app/dashboard/orders/order-rows";
import { parseSourceFilter } from "@/server/tracking/attribution";

export async function GET(req: NextRequest) {
  const { tenantId } = await requireOrdersPermission();
  return NextResponse.json(await listOrderRows(tenantId, parseSourceFilter(req.nextUrl.searchParams.get("source"))));
}
