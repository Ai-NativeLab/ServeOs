import Link from "next/link";
import { DETAIL_ORDER_LIMIT, type CustomerOrderSummary, type CustomerTotals } from "@/server/customers";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Card } from "@/components/ui/card";
import {
  Table, TableHeader, TableBody, TableRow, TableHead, TableCell,
} from "@/components/ui/table";
import { formatDayTime } from "@/lib/datetime";

const CHANNEL: Record<CustomerOrderSummary["channel"], string> = { web: "Storefront", pos: "Till", whatsapp: "WhatsApp" };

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
export function CustomerOrdersTable({ orders, totalCount, timezone }: {
  orders: CustomerOrderSummary[]; totalCount: number; timezone: string;
}) {
  if (orders.length === 0) {
    return <EmptyState title="No orders yet" description="Orders this customer places will appear here." />;
  }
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
                <TableCell><StatusBadge status={o.status} /></TableCell>
                <TableCell>{o.paymentStatus.replace(/_/g, " ")}</TableCell>
                <TableCell className="text-right font-mono text-sm">{Number(o.total).toFixed(2)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
      {totalCount > orders.length && (
        <p className="mt-2 text-xs text-muted-foreground">
          Showing the {DETAIL_ORDER_LIMIT} most recent of {totalCount} orders. The totals above cover all of them.
        </p>
      )}
    </>
  );
}
