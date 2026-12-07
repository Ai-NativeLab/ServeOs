import { requireOrdersPermission } from "../orders-permission";
import { getTenantById } from "@/server/tenancy";
import { tenantRealtimeConfig } from "@/server/realtime/token";
import { listOrderSources, parseSourceFilter } from "@/server/tracking/attribution";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { OrdersTable } from "./OrdersTable";
import { listOrderRows } from "./order-rows";

const selectClass =
  "h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring";

export default async function OrdersPage({ searchParams }: { searchParams: Promise<{ source?: string }> }) {
  const { tenantId } = await requireOrdersPermission();
  const source = parseSourceFilter((await searchParams).source);
  const [rows, tenant, sources] = await Promise.all([
    listOrderRows(tenantId, source),
    getTenantById(tenantId),
    listOrderSources(tenantId),
  ]);
  return (
    <>
      <PageHeader
        eyebrow="Operations"
        title="Orders"
        description="Live view of incoming and in-progress orders. Refreshes automatically."
      />
      {sources.length > 0 && (
        // A GET form: the filter lives in the URL, so it survives a reload and can be shared.
        <form method="get" className="mb-4 flex items-center gap-2 text-sm">
          <label htmlFor="source" className="text-muted-foreground">Source</label>
          <select id="source" name="source" defaultValue={source ?? ""} className={selectClass}>
            <option value="">All sources</option>
            {sources.map((s) => (
              <option key={s.source} value={s.source}>{s.source} ({s.orders})</option>
            ))}
          </select>
          <button type="submit" className="h-9 rounded-md border border-input px-3 font-medium">Filter</button>
        </form>
      )}
      <OrdersTable
        initial={rows}
        source={source}
        timezone={tenant?.timezone ?? "Africa/Cairo"}
        // Minted here, from the session that already proved this tenant — the
        // browser never names the tenant it wants to listen to.
        realtime={tenantRealtimeConfig(tenantId)}
      />
    </>
  );
}
