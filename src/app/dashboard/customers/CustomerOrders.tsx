import Link from "next/link";
import type { CustomerOrderSummary, CustomerTotals, OrderPage, PhoneCheck } from "@/server/customers";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Card } from "@/components/ui/card";
import {
  Table, TableHeader, TableBody, TableRow, TableHead, TableCell,
} from "@/components/ui/table";
import { formatDayTime } from "@/lib/datetime";

const CHANNEL: Record<CustomerOrderSummary["channel"], string> = { web: "Storefront", pos: "Till", whatsapp: "WhatsApp" };

/**
 * How a phone number's status reads to a merchant. Two different facts get two
 * different sentences: only "verified" means a code reached the handset.
 */
export const PHONE_CHECK_LABEL: Record<PhoneCheck, string> = {
  verified: "Phone verified (code sent to the number)",
  confirmed_by_account_holder: "Confirmed by account holder via emailed code — not proof of the handset",
  none: "Phone not confirmed",
};

/** The three numbers a merchant asks about a customer. */
export function CustomerTotalsCards({ totals, timezone }: { totals: CustomerTotals; timezone: string }) {
  const tiles = [
    { label: "Orders", value: String(totals.orderCount) },
    { label: "Order value", value: Number(totals.orderValue).toFixed(2), hint: "Excludes cancelled and rejected orders; refunds are not deducted." },
    { label: "Last order", value: totals.lastOrderAt ? formatDayTime(totals.lastOrderAt, timezone) : "—" },
  ];
  return (
    <div className="mb-4 grid gap-4 sm:grid-cols-3">
      {tiles.map((tile) => (
        <Card key={tile.label} className="p-5">
          <div className="eyebrow mb-1.5 text-primary">{tile.label}</div>
          <div className="font-display text-xl font-bold text-ink">{tile.value}</div>
          {tile.hint && <p className="mt-1 text-xs text-muted-foreground">{tile.hint}</p>}
        </Card>
      ))}
    </div>
  );
}

/** A person's orders, newest first, each opening the order's own page. */
export function CustomerOrdersTable({ orders, totalCount, orderPage, basePath, timezone }: {
  orders: CustomerOrderSummary[]; totalCount: number; orderPage: OrderPage;
  /** This customer's page, to which `?page=N` is added. */
  basePath: string; timezone: string;
}) {
  if (totalCount === 0) {
    return <EmptyState title="No orders yet" description="Orders this customer places will appear here." />;
  }
  const { page, pageSize, pageCount } = orderPage;
  const pageHref = (n: number) => (n > 1 ? `${basePath}?page=${n}` : basePath);
  const first = (page - 1) * pageSize + 1;
  return (
    <>
      <Card className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="eyebrow">Order</TableHead>
              <TableHead className="eyebrow">Placed</TableHead>
              <TableHead className="eyebrow">Channel</TableHead>
              <TableHead className="eyebrow">Status</TableHead>
              <TableHead className="eyebrow">Payment</TableHead>
              <TableHead className="eyebrow text-right">Total</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {orders.map((o) => (
              <TableRow key={o.id}>
                <TableCell className="font-medium">
                  <Link href={`/dashboard/orders/${o.id}`} className="text-ink hover:underline">#{o.orderNumber}</Link>
                </TableCell>
                <TableCell className="text-muted-foreground">{formatDayTime(o.placedAt, timezone)}</TableCell>
                <TableCell>{CHANNEL[o.channel]} · {o.fulfillmentType}</TableCell>
                <TableCell><StatusBadge status={o.status} fulfillmentType={o.fulfillmentType} /></TableCell>
                <TableCell>{o.paymentStatus.replace(/_/g, " ")}</TableCell>
                <TableCell className="text-right font-mono text-sm">{Number(o.total).toFixed(2)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
      {pageCount > 1 && (
        <nav aria-label="Order pages" className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
          <span>
            {orders.length === 0
              ? `No orders on this page — ${totalCount} in total`
              : `Showing ${first}–${first + orders.length - 1} of ${totalCount} orders`}
          </span>
          <span className="flex items-center gap-3">
            {page > 1
              ? <Link href={pageHref(Math.min(page - 1, pageCount))} className="font-medium text-ink hover:underline">Newer</Link>
              : <span aria-disabled="true">Newer</span>}
            <span>Page {page} of {pageCount}</span>
            {page < pageCount
              ? <Link href={pageHref(page + 1)} className="font-medium text-ink hover:underline">Older</Link>
              : <span aria-disabled="true">Older</span>}
          </span>
        </nav>
      )}
    </>
  );
}
