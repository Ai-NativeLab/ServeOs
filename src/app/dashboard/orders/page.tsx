import { requireOrdersPermission } from "../orders-permission";
import { listOrders, toOrderRow } from "@/server/ordering/service";
import { orderBalances } from "@/server/payments/deposits";
import { getTenantById } from "@/server/tenancy";
import { tenantRealtimeConfig } from "@/server/realtime/token";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { OrdersTable } from "./OrdersTable";

export default async function OrdersPage() {
  const { tenantId } = await requireOrdersPermission();
  const orders = await listOrders(tenantId, { limit: 100 });
  const balances = await orderBalances(tenantId, orders);
  const tenant = await getTenantById(tenantId);
  return (
    <>
      <PageHeader
        eyebrow="Operations"
        title="Orders"
        description="Live view of incoming and in-progress orders. Refreshes automatically."
      />
      <OrdersTable
        initial={orders.map((o) => toOrderRow(o, balances.get(o.id) ?? null))}
        timezone={tenant?.timezone ?? "Africa/Cairo"}
        // Minted here, from the session that already proved this tenant — the
        // browser never names the tenant it wants to listen to.
        realtime={tenantRealtimeConfig(tenantId)}
      />
    </>
  );
}
