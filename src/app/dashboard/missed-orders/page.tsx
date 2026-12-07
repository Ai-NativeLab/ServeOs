import Link from "next/link";
import { requireCustomersPermission } from "../customers-permission";
import { listMissedOrders, MISSED_PAGE_SIZE } from "@/server/missed-orders";
import { missedOrderReasonEnum, missedOrderStatusEnum, type MissedOrderReason, type MissedOrderStatus } from "@/server/missed-orders/schema";
import { getTenantById } from "@/server/tenancy";
import { formatDayTime } from "@/lib/datetime";
import { recordMissedOrdersListView } from "@/server/audit/read-events";
import { actionAudit } from "@/server/audit/action-context";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Card } from "@/components/ui/card";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";

const REASON_LABEL: Record<MissedOrderReason, string> = {
  validation_failed: "Form error", refused: "Refused", abandoned: "Left checkout",
  // Order protection (G6, #236).
  blocked_phone: "Blocked number", phone_limit: "Daily limit", phone_unconfirmed: "Phone not confirmed", bot_suspected: "Automated",
};
const STATUS_LABEL: Record<MissedOrderStatus, string> = {
  open: "Open", converted: "Converted", dismissed: "Dismissed", followed_up: "Followed up",
};
const inputCls = "rounded-lg border border-border bg-background px-2.5 py-1.5 text-sm text-ink";

/** Missed orders (G5, #228): checkouts that did not become orders. customers:manage. */
export default async function MissedOrdersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await requireCustomersPermission();
  const sp = await searchParams;
  const first = (k: string) => { const v = sp[k]; return (Array.isArray(v) ? v[0] : v) ?? ""; };
  const q = first("q").trim();
  const status = (missedOrderStatusEnum.enumValues as readonly string[]).includes(first("status")) ? (first("status") as MissedOrderStatus) : undefined;
  const reason = (missedOrderReasonEnum.enumValues as readonly string[]).includes(first("reason")) ? (first("reason") as MissedOrderReason) : undefined;
  const day = (s: string) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : undefined);
  const from = day(first("from"));
  const toDay = day(first("to"));
  const to = toDay ? new Date(toDay.getTime() + 24 * 60 * 60 * 1000) : undefined;
  const [{ rows, total, page }, tenant] = await Promise.all([
    listMissedOrders(ctx.tenantId, { q, status, reason, from, to, page: Number(first("page")) || 1 }),
    getTenantById(ctx.tenantId),
  ]);
  // Names, phones and carts of people who are not yet customers: a sensitive
  // read, logged like the customer directory (page, rows, whether searched).
  await recordMissedOrdersListView(ctx.tenantId, { page, searched: q.length > 0, shown: rows.length }, await actionAudit(ctx));
  const tz = tenant?.timezone ?? "Africa/Cairo";
  const pageCount = Math.max(1, Math.ceil(total / MISSED_PAGE_SIZE));
  const pageHref = (n: number) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ q, status: status ?? "", reason: reason ?? "", from: first("from"), to: first("to") })) if (v) p.set(k, v);
    if (n > 1) p.set("page", String(n));
    const s = p.toString();
    return s ? `/dashboard/missed-orders?${s}` : "/dashboard/missed-orders";
  };

  return (
    <>
      <PageHeader
        eyebrow="Orders"
        title="Missed orders"
        description="Checkouts that stopped after the shopper entered a phone number: refused, failed, or left. Convert one into an order, or dismiss it. Deleted after 30 days; once converted, only the link to the order is kept."
      />
      <form method="get" role="search" className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3">
        <input name="q" type="search" defaultValue={q} aria-label="Search missed orders" placeholder="Name or phone" className={`${inputCls} min-w-40 flex-1`} />
        <select name="status" defaultValue={status ?? ""} aria-label="Status" className={inputCls}>
          <option value="">Any status</option>
          {missedOrderStatusEnum.enumValues.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
        </select>
        <select name="reason" defaultValue={reason ?? ""} aria-label="Reason" className={inputCls}>
          <option value="">Any reason</option>
          {missedOrderReasonEnum.enumValues.map((r) => <option key={r} value={r}>{REASON_LABEL[r]}</option>)}
        </select>
        <input name="from" type="date" defaultValue={first("from")} aria-label="From" className={inputCls} />
        <input name="to" type="date" defaultValue={first("to")} aria-label="To" className={inputCls} />
        <button type="submit" className="rounded-lg bg-primary px-4 py-1.5 text-sm font-semibold text-primary-foreground">Filter</button>
        {(q || status || reason || from || to) && <Link href="/dashboard/missed-orders" className="text-sm text-muted-foreground hover:text-foreground">Clear</Link>}
      </form>

      {rows.length === 0 ? (
        <EmptyState title="No missed orders" description="When a shopper enters their phone at checkout and does not finish, the cart appears here." />
      ) : (
        <Card className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead><TableHead>Shopper</TableHead><TableHead>Items</TableHead>
                <TableHead className="text-end">Cart</TableHead><TableHead>Reason</TableHead><TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((m) => (
                <TableRow key={m.id} data-testid="missed-order-row">
                  <TableCell className="whitespace-nowrap text-xs">{formatDayTime(m.updatedAt, tz)}</TableCell>
                  <TableCell>
                    <Link href={`/dashboard/missed-orders/${m.id}`} className="font-medium text-ink hover:underline">{m.customerName || (m.status === "converted" ? "Converted" : "—")}</Link>
                    <div className="font-mono text-xs text-muted-foreground" dir="ltr">{m.phone}</div>
                  </TableCell>
                  <TableCell className="text-xs">{m.cart.map((l) => `${l.quantity}× ${l.nameEn || l.nameAr}`).join(", ")}</TableCell>
                  <TableCell className="text-end font-mono text-xs">{m.cart.reduce((s, l) => s + l.unitPrice * l.quantity, 0).toFixed(2)}</TableCell>
                  <TableCell className="text-xs">{REASON_LABEL[m.reason]}{m.reasonDetail ? <span className="block text-muted-foreground">{m.reasonDetail}</span> : null}</TableCell>
                  <TableCell className="text-xs">{STATUS_LABEL[m.status]}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      {pageCount > 1 && (
        <div className="mt-3 flex items-center gap-3 text-sm">
          {page > 1 && <Link href={pageHref(page - 1)}>Previous</Link>}
          <span className="text-muted-foreground">Page {page} of {pageCount}</span>
          {page < pageCount && <Link href={pageHref(page + 1)}>Next</Link>}
        </div>
      )}
    </>
  );
}
