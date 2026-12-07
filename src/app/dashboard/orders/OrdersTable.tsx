"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bike, FileText, MessageCircle, Package, ShoppingBag, StickyNote } from "lucide-react";
import type { OrderListRow } from "@/server/ordering/search";
import type { TenantEventType, TenantRealtimeConfig } from "@/lib/realtime";
import { useTenantEvents, RELAXED_POLL_MS } from "@/lib/realtime-client";
import { cn } from "@/lib/utils";
import { formatDayTime } from "@/lib/datetime";
import { customerOrderWhatsappLink } from "@/lib/whatsapp";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { EmptyState } from "@/components/dashboard/EmptyState";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { BulkActions } from "./BulkActions";
import { bulkSelectableIds, isBulkSelectable } from "./bulk-selection";

/** #165: an offline payment awaiting verification blocks hand-over — make that
 * impossible to miss on a busy kitchen screen, not just red text. */
function PaymentBadge({ status }: { status: string }) {
  if (status === "pending_verification") {
    return (
      <span className="inline-flex items-center rounded-full border border-status-danger-fg/30 bg-status-danger-fg/10 px-2 py-0.5 text-xs font-semibold text-status-danger-fg">
        ⚠ Payment unverified
      </span>
    );
  }
  return (
    <span className={cn("text-xs font-medium", status === "paid" ? "text-status-ready-fg" : "text-status-danger-fg")}>
      {status.replace(/_/g, " ")}
    </span>
  );
}

/** That the order has staff notes, and how many. The text stays on the detail page. */
function NoteCount({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span className="inline-flex items-center gap-0.5 text-xs text-muted-foreground" title={`${count} staff note${count === 1 ? "" : "s"}`}>
      <StickyNote className="size-3.5" strokeWidth={1.5} />{count}
      <span className="sr-only"> staff note{count === 1 ? "" : "s"}</span>
    </span>
  );
}

function RowAction({ href, label, external, children }: {
  href: string; label: string; external?: boolean; children: React.ReactNode;
}) {
  const cls = "inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
  return external ? (
    <a href={href} target="_blank" rel="noopener noreferrer" aria-label={label} title={label} className={cls}>{children}</a>
  ) : (
    <Link href={href} aria-label={label} title={label} className={cls}>{children}</Link>
  );
}

/** Opens a WhatsApp chat with the customer, prefilled with the order. Renders
 *  nothing for a walk-in sale or a number that cannot be messaged. */
function WhatsappAction({ row, store }: { row: OrderListRow; store: { name: string; country: string; defaultLocale: string } }) {
  const href = customerOrderWhatsappLink(row, store);
  if (!href) return null;
  return (
    <span className="flex items-center">
      <RowAction href={href} external label={`Message the customer on WhatsApp about order ${row.orderNumber}`}>
        <MessageCircle className="size-4" strokeWidth={1.5} />
      </RowAction>
    </span>
  );
}

const CHANNEL_LABEL: Record<string, string> = { web: "Web", pos: "POS", whatsapp: "WhatsApp" };

/** A web order, a status change, or a till's queue landing after an outage —
 *  all of them change what belongs on this screen. */
const ORDER_EVENTS: TenantEventType[] = ["orders.changed", "sync.applied"];

function ScheduledChip({ iso, timezone }: { iso: string | null; timezone: string }) {
  if (!iso) return null;
  return (
    <span className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-ink">
      Scheduled · {formatDayTime(new Date(iso), timezone)}
    </span>
  );
}

/** The cadence when this table is on its own. Realtime relaxes it to
 *  RELAXED_POLL_MS, and only while the channel is actually joined. */
const POLL_MS = 8000;
/** A burst of events (a till flushing an outage) costs one server render. */
const COALESCE_MS = 300;

/**
 * The order list. The rows are rendered on the server from the query string
 * (search, filters, cursor) — this component never fetches or filters them. It
 * keeps the page live by asking the server to render again: on a realtime
 * event, and on a poll that relaxes while realtime is joined. The re-render
 * goes through the same session, permission check and RLS as the first one.
 */
export function OrdersTable({ rows, timezone, filtered, realtime, store }: {
  rows: OrderListRow[];
  timezone: string;
  /** Who the WhatsApp message is from, and how to read a local phone number. */
  store: { name: string; country: string; defaultLocale: string };
  /** Whether any search term or filter is applied — picks the empty-state copy. */
  filtered: boolean;
  realtime: TenantRealtimeConfig | null;
}) {
  const router = useRouter();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => router.refresh(), COALESCE_MS);
  }, [router]);

  const live = useTenantEvents(realtime, ORDER_EVENTS, refresh);

  useEffect(() => {
    const id = setInterval(() => router.refresh(), live ? RELAXED_POLL_MS : POLL_MS);
    return () => clearInterval(id);
  }, [router, live]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  // Selection is by id and survives a refresh; an order that has left the page
  // (moved to another status tab, paged away) simply drops out of `selected`.
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const selected = useMemo(() => rows.filter((r) => selectedIds.has(r.id) && isBulkSelectable(r)), [rows, selectedIds]);
  const selectable = useMemo(() => bulkSelectableIds(rows), [rows]);
  const allSelected = selectable.length > 0 && selected.length === selectable.length;
  const toggle = (id: string) => setSelectedIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const toggleAll = () => setSelectedIds(allSelected ? new Set() : new Set(selectable));
  const clearSelection = useCallback(() => setSelectedIds(new Set()), []);

  if (rows.length === 0) {
    return filtered ? (
      <EmptyState title="No orders match" description="Try a different search term, or clear some filters." />
    ) : (
      <EmptyState title="No orders yet" description="New orders from your storefront will appear here automatically." />
    );
  }

  return (
    <>
      <BulkActions selected={selected} onDone={clearSelection} />

      {/* Mobile: order cards */}
      <ul className="md:hidden space-y-2">
        {rows.map((r) => (
          <li key={r.id} className="flex items-stretch gap-2">
            <label className="flex items-center px-1">
              <input
                type="checkbox" className="size-4" checked={selectedIds.has(r.id)} onChange={() => toggle(r.id)}
                disabled={!isBulkSelectable(r)}
                aria-label={isBulkSelectable(r) ? `Select order ${r.orderNumber}` : `Order ${r.orderNumber} is a POS sale — change it at the till`}
              />
            </label>
            <Link
              href={`/dashboard/orders/${r.id}`}
              className={cn("block min-w-0 flex-1 rounded-xl border bg-card p-4", r.status === "pending" && "bg-primary/5")}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-sm">{r.orderNumber}</span>
                <StatusBadge status={r.status} />
              </div>
              <div className="mt-1 flex items-center justify-between gap-2">
                <span className="text-sm text-ink truncate">{r.customerName} <NoteCount count={r.noteCount} /></span>
                <span className="font-mono text-sm">{Number(r.total).toFixed(2)}</span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  {r.fulfillmentType === "delivery"
                    ? <Bike className="size-3.5" strokeWidth={1.5} />
                    : <ShoppingBag className="size-3.5" strokeWidth={1.5} />}
                  {r.fulfillmentType === "delivery" ? "Delivery" : "Pickup"} · {CHANNEL_LABEL[r.channel] ?? r.channel}
                </span>
                <PaymentBadge status={r.paymentStatus} />
              </div>
              <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>{formatDayTime(new Date(r.placedAt), timezone)}</span>
                <span className="truncate">{r.assigneeName ?? ""}</span>
              </div>
              <ScheduledChip iso={r.scheduledFor} timezone={timezone} />
            </Link>
            <WhatsappAction row={r} store={store} />
          </li>
        ))}
      </ul>

      {/* Desktop: table */}
      <div className="hidden md:block rounded-xl border bg-card overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8">
                <input type="checkbox" className="size-4" checked={allSelected} onChange={toggleAll} disabled={selectable.length === 0} aria-label="Select all orders on this page" />
              </TableHead>
              <TableHead className="eyebrow">#</TableHead>
              <TableHead className="eyebrow">Placed</TableHead>
              <TableHead className="eyebrow">Customer</TableHead>
              <TableHead className="eyebrow">Type</TableHead>
              <TableHead className="eyebrow text-right">Total</TableHead>
              <TableHead className="eyebrow">Payment</TableHead>
              <TableHead className="eyebrow">Status</TableHead>
              <TableHead className="eyebrow">Assigned</TableHead>
              <TableHead className="eyebrow"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow
                key={r.id}
                onClick={() => router.push(`/dashboard/orders/${r.id}`)}
                className={cn("cursor-pointer", r.status === "pending" && "bg-primary/5")}
              >
                <TableCell onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox" className="size-4" checked={selectedIds.has(r.id)} onChange={() => toggle(r.id)}
                    disabled={!isBulkSelectable(r)}
                    aria-label={isBulkSelectable(r) ? `Select order ${r.orderNumber}` : `Order ${r.orderNumber} is a POS sale — change it at the till`}
                  />
                </TableCell>
                <TableCell className="font-mono text-sm">
                  <Link
                    href={`/dashboard/orders/${r.id}`}
                    className="rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {r.orderNumber}
                  </Link>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                  {formatDayTime(new Date(r.placedAt), timezone)}
                </TableCell>
                <TableCell>
                  <div className="text-sm text-ink">{r.customerName} <NoteCount count={r.noteCount} /></div>
                  <div className="font-mono text-xs text-muted-foreground">{r.customerPhone}</div>
                </TableCell>
                <TableCell>
                  <div className="space-y-0.5">
                    {r.fulfillmentType === "delivery"
                      ? <span className="inline-flex items-center gap-1.5 text-sm"><Bike className="size-4" strokeWidth={1.5} />Delivery</span>
                      : <span className="inline-flex items-center gap-1.5 text-sm"><ShoppingBag className="size-4" strokeWidth={1.5} />Pickup</span>}
                    <div className="text-xs text-muted-foreground">{CHANNEL_LABEL[r.channel] ?? r.channel}</div>
                    <ScheduledChip iso={r.scheduledFor} timezone={timezone} />
                  </div>
                </TableCell>
                <TableCell className="font-mono text-sm text-right">{Number(r.total).toFixed(2)}</TableCell>
                <TableCell><PaymentBadge status={r.paymentStatus} /></TableCell>
                <TableCell><StatusBadge status={r.status} /></TableCell>
                <TableCell className="text-sm text-muted-foreground">{r.assigneeName ?? "—"}</TableCell>
                {/* Row actions: done from the list, without opening the order. */}
                <TableCell onClick={(e) => e.stopPropagation()}>
                  <div className="flex items-center gap-1">
                    <WhatsappAction row={r} store={store} />
                    <RowAction href={`/dashboard/orders/${r.id}/print/invoice`} label={`Print invoice for order ${r.orderNumber}`}>
                      <FileText className="size-4" strokeWidth={1.5} />
                    </RowAction>
                    <RowAction href={`/dashboard/orders/${r.id}/print/packing-slip`} label={`Print packing slip for order ${r.orderNumber}`}>
                      <Package className="size-4" strokeWidth={1.5} />
                    </RowAction>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
