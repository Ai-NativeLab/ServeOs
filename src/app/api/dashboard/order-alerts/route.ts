import { NextRequest, NextResponse } from "next/server";
import { requireOrdersPermission } from "@/app/dashboard/orders-permission";
import { listNewOnlineOrders } from "@/server/order-alerts";

/**
 * The dashboard shell's new-order feed: online orders placed since `since`
 * (the cursor this endpoint handed out last time). Called on a realtime
 * `orders.changed` and on the fallback poll — the broadcast carries ids only,
 * the orders always come from here, through the session and the tenant's RLS.
 */
export async function GET(req: NextRequest) {
  const { tenantId } = await requireOrdersPermission();
  const raw = req.nextUrl.searchParams.get("since");
  const parsed = raw ? new Date(raw) : null;
  const since = parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
  return NextResponse.json(await listNewOnlineOrders(tenantId, since), {
    headers: { "Cache-Control": "no-store" },
  });
}
