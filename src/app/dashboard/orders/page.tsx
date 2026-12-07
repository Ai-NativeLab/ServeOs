import { requireOrdersPermission } from "../orders-permission";
import { listOrders, toOrderRow } from "@/server/ordering/service";
import { getTenantById } from "@/server/tenancy";
import { tenantRealtimeConfig } from "@/server/realtime/token";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { OrdersTable } from "./OrdersTable";
import { BulkSendPanel } from "./BulkSendPanel";
import { listSendableOrders } from "@/server/shipping/couriers/send";
import { listCourierAccounts } from "@/server/shipping/couriers";

/**
 * The bulk "Send selected to courier" action runs on this page: it starts sends
 * only within BULK_SEND_BUDGET_MS (75 s) and the page allows 120 s, so the
 * last send in flight finishes (S6 review item 5). Orders not reached are
 * listed back to the merchant to send again.
 */
export const maxDuration = 120;

export default async function OrdersPage() {
  const { tenantId } = await requireOrdersPermission();
  const orders = await listOrders(tenantId, { limit: 100 });
  const tenant = await getTenantById(tenantId);
  // S6: shipped orders that can go to a courier now. Empty (and the panel
  // hidden) for every tenant that has none, so other verticals see no change.
  const sendable = await listSendableOrders(tenantId);
  const couriers = sendable.length ? (await listCourierAccounts(tenantId)).map((a) => ({ code: a.courier, name: a.name })) : [];
  return (
    <>
      <PageHeader
        eyebrow="Operations"
        title="Orders"
        description="Live view of incoming and in-progress orders. Refreshes automatically."
      />
      <BulkSendPanel
        rows={sendable.map((o) => ({ id: o.id, orderNumber: o.orderNumber, customerName: o.customerName, total: o.total, status: o.status, area: o.deliveryAreaNameSnapshot }))}
        couriers={couriers}
      />
      <OrdersTable
        initial={orders.map(toOrderRow)}
        timezone={tenant?.timezone ?? "Africa/Cairo"}
        // Minted here, from the session that already proved this tenant — the
        // browser never names the tenant it wants to listen to.
        realtime={tenantRealtimeConfig(tenantId)}
      />
    </>
  );
}
