import { NextResponse } from "next/server";
import { requireOrdersPermission } from "@/app/dashboard/orders-permission";
import { listOrders, toOrderRow } from "@/server/ordering/service";
import { orderBalances } from "@/server/payments/deposits";

export async function GET() {
  const { tenantId } = await requireOrdersPermission();
  const orders = await listOrders(tenantId, { limit: 100 });
  const balances = await orderBalances(tenantId, orders);
  return NextResponse.json(orders.map((o) => toOrderRow(o, balances.get(o.id) ?? null)));
}
