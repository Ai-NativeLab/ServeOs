import { listOrders, toOrderRow, type OrderRow } from "@/server/ordering/service";
import { getOrderSources } from "@/server/tracking/attribution";

/** The orders list as the page and its polling endpoint both serve it (G1:
 *  with each web order's source, optionally filtered to one source). */
export async function listOrderRows(tenantId: string, source: string | null): Promise<OrderRow[]> {
  const orders = await listOrders(tenantId, { limit: 100, ...(source ? { source } : {}) });
  const sources = await getOrderSources(tenantId, orders.map((o) => o.id));
  return orders.map((o) => ({ ...toOrderRow(o), source: sources.get(o.id) ?? null }));
}
