import { NextRequest, NextResponse } from "next/server";
import { requirePosDevice } from "@/server/pos/require-device";
import { posAuthResponse } from "@/server/pos/errors";
import { listOrders } from "@/server/ordering/service";
import { getOrderBalance } from "@/server/payments/deposits";

/**
 * Live order queue for the device's branch — online (storefront) and walk-in
 * (POS) orders together. Walk-in orders are the ones named "Walk-in".
 */
export async function GET(req: NextRequest) {
  let device;
  try {
    device = await requirePosDevice(req);
  } catch (e) {
    const authRes = posAuthResponse(e);
    if (authRes) return authRes;
    throw e;
  }

  const orders = await listOrders(device.tenantId, { branchId: device.branchId, limit: 50 });
  // #232: what the till still collects on a deposit order whose deposit is in.
  const balances = new Map<string, string>();
  for (const o of orders) {
    if (o.depositAmount !== null && o.paymentStatus === "partially_paid") {
      balances.set(o.id, (await getOrderBalance(device.tenantId, o.id)).balance);
    }
  }
  const rows = orders.map((o) => ({
    id: o.id,
    orderNumber: o.orderNumber,
    customerName: o.customerName,
    fulfillmentType: o.fulfillmentType,
    total: String(o.total),
    status: o.status,
    paymentStatus: o.paymentStatus,
    placedAt: o.placedAt,
    source: o.customerName === "Walk-in" ? ("walkin" as const) : ("online" as const),
    balanceDue: balances.get(o.id) ?? null,
  }));
  return NextResponse.json({ orders: rows, syncedAt: new Date().toISOString() });
}
