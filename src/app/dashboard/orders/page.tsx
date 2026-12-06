import Link from "next/link";
import { requireOrdersPermission } from "../orders-permission";
import { pendingOrderCount } from "@/server/ordering/service";
import {
  searchOrders, parseOrderSearchParams, orderSearchQueryString, ORDER_VIEWS, type OrderView,
} from "@/server/ordering/search";
import { listBranches } from "@/server/branches/service";
import { listAssignableStaff } from "@/server/ordering/assignment";
import { tenantRealtimeConfig } from "@/server/realtime/token";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { cn } from "@/lib/utils";
import { OrderFilters } from "./OrderFilters";
import { OrdersTable } from "./OrdersTable";

const VIEW_TABS: { key: "all" | OrderView; label: string }[] = [
  { key: "all", label: "All" },
  { key: "pending", label: "Pending" },
  { key: "preparing", label: "Preparing" },
  { key: "ready", label: "Ready" },
];

/** Which quick tab the current status filter corresponds to, if any. */
function activeView(statuses: readonly string[] | undefined): "all" | OrderView | null {
  if (!statuses?.length) return "all";
  for (const [key, set] of Object.entries(ORDER_VIEWS)) {
    if (set.length === statuses.length && set.every((s) => statuses.includes(s))) return key as OrderView;
  }
  return null;
}

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, tenant } = await requireOrdersPermission();
  const sp = await searchParams;
  const filters = parseOrderSearchParams(sp);
  const rawCursor = Array.isArray(sp.cursor) ? sp.cursor[0] : sp.cursor;
  const timezone = tenant?.timezone ?? "Africa/Cairo";

  const [page, pending, branches, staff] = await Promise.all([
    searchOrders(tenantId, filters, { cursor: rawCursor, timezone }),
    pendingOrderCount(tenantId),
    listBranches(tenantId),
    listAssignableStaff(tenantId),
  ]);

  const view = activeView(filters.statuses);
  // A tab keeps every other filter and swaps only the status set.
  const { statuses: _statuses, ...withoutStatus } = filters;
  const tabHref = (key: "all" | OrderView) => {
    const qs = orderSearchQueryString(withoutStatus, key === "all" ? {} : { view: key });
    return qs ? `/dashboard/orders?${qs}` : "/dashboard/orders";
  };
  const filtered = Object.keys(filters).length > 0;
  const currentQs = orderSearchQueryString(filters);
  const firstPageHref = currentQs ? `/dashboard/orders?${currentQs}` : "/dashboard/orders";

  return (
    <>
      <PageHeader
        eyebrow="Operations"
        title="Orders"
        description="Search every order, newest first. Refreshes automatically."
      />

      <div className="space-y-4">
        <nav aria-label="Order status" className="inline-flex flex-wrap gap-1 rounded-lg bg-muted p-1">
          {VIEW_TABS.map((t) => (
            <Link
              key={t.key}
              href={tabHref(t.key)}
              aria-current={view === t.key ? "page" : undefined}
              className={cn(
                "inline-flex items-center rounded-md px-3 py-1 text-sm font-medium",
                view === t.key ? "bg-background text-ink shadow-sm" : "text-muted-foreground hover:text-ink",
              )}
            >
              {t.label}
              {t.key === "pending" && pending > 0 && (
                <span className="ml-1.5 rounded-full bg-primary px-1.5 text-[10px] text-primary-foreground">{pending}</span>
              )}
            </Link>
          ))}
        </nav>

        <OrderFilters filters={filters} branches={branches.map((b) => ({ id: b.id, name: b.name }))} staff={staff} />

        <OrdersTable
          rows={page.rows}
          timezone={timezone}
          filtered={filtered}
          // Minted here, from the session that already proved this tenant — the
          // browser never names the tenant it wants to listen to.
          realtime={tenantRealtimeConfig(tenantId)}
        />

        <nav aria-label="Pages" className="flex flex-wrap items-center justify-between gap-2 text-sm">
          {rawCursor ? (
            <Link href={firstPageHref} className="rounded-lg border border-border px-3 py-1.5 hover:bg-muted">
              ← Newest orders
            </Link>
          ) : <span />}
          {page.nextCursor ? (
            <Link
              href={`/dashboard/orders?${orderSearchQueryString(filters, { cursor: page.nextCursor })}`}
              className="rounded-lg border border-border px-3 py-1.5 hover:bg-muted"
            >
              Older orders →
            </Link>
          ) : (
            page.rows.length > 0 && <span className="text-muted-foreground">End of results</span>
          )}
        </nav>
      </div>
    </>
  );
}
