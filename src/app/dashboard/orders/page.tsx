import { requireOrdersPermission } from "../orders-permission";
import { listOrders, toOrderRow } from "@/server/ordering/service";
import { getTenantById } from "@/server/tenancy";
import { tenantRealtimeConfig } from "@/server/realtime/token";
import { PageHeader } from "@/components/dashboard/PageHeader";
import Link from "next/link";
import { can } from "@/server/rbac/authorize";
import { OrdersTable } from "./OrdersTable";

export default async function OrdersPage() {
  const { tenantId, roleKeys } = await requireOrdersPermission();
  const orders = await listOrders(tenantId, { limit: 100 });
  const tenant = await getTenantById(tenantId);
  return (
    <>
      <PageHeader
        eyebrow="Operations"
        title="Orders"
        description="Live view of incoming and in-progress orders. Refreshes automatically."
        action={can(roleKeys, "customers:manage")
          ? <Link href="/dashboard/missed-orders" className="text-sm font-medium text-primary hover:underline">Missed orders</Link>
          : undefined}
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
