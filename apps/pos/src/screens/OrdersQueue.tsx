import { useCallback, useEffect, useState } from "react";
import type { OrderSummary } from "../../electron/preload";

// Next status offered per current status (POS-manageable flow).
const NEXT: Record<string, { to: string; label: string } | undefined> = {
  pending: { to: "confirmed", label: "Accept" },
  confirmed: { to: "preparing", label: "Start preparing" },
  preparing: { to: "ready", label: "Mark ready" },
  ready: { to: "completed", label: "Complete" },
  out_for_delivery: { to: "completed", label: "Complete" },
};

const STATUS_LABEL: Record<string, string> = {
  pending: "Pending", confirmed: "Confirmed", preparing: "Preparing",
  ready: "Ready", out_for_delivery: "Out for delivery", completed: "Completed",
  rejected: "Rejected", cancelled: "Cancelled",
};

/** What the queue costs the server on its own, and what it costs once the
 *  subscription is carrying the news. Still a real interval either way — the
 *  net under a channel that died without saying so. */
const POLL_MS = 8000;
const RELAXED_POLL_MS = 60_000;

/** Web (online-placed) orders live only on the server — there is no local
 *  copy to fall back on, so an outage means the queue has nothing to show
 *  rather than a stale one (pos-main's getOrders already answers `[]` while
 *  offline; this notice explains why instead of just looking empty). */
export function OrdersQueue({ offline }: { offline: boolean }) {
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  /** The server's refusal for the last order the cashier tried to advance —
   *  e.g. an unverified offline payment that must be resolved in the payments
   *  queue first (#165). Cleared on the next attempt. */
  const [refusal, setRefusal] = useState<{ orderId: string; message: string } | null>(null);
  /** Only true while main's channel is actually joined. Realtime off, blocked
   *  by the café's network, or unauthorized → this stays false and the queue
   *  polls exactly as it did before. */
  const [live, setLive] = useState(false);

  const refresh = useCallback(async () => {
    setOrders(await window.pos.getOrders());
  }, []);

  // The signal says only that something moved; the orders themselves still
  // come from the same server call the poll makes.
  useEffect(() => window.pos.onRealtimeEvent((message) => {
    if (message.kind === "status") setLive(message.live);
    else void refresh();
  }), [refresh]);

  useEffect(() => {
    if (offline) return;
    // Fetch on mount + poll; setState happens after an async fetch, not synchronously.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const id = setInterval(() => void refresh(), live ? RELAXED_POLL_MS : POLL_MS);
    return () => clearInterval(id);
  }, [refresh, offline, live]);

  /** #232: the balance of a deposit order, taken in cash; the server records exactly what is owed. */
  async function collect(o: OrderSummary) {
    if (!o.balanceDue) return;
    setBusy(o.id);
    setRefusal(null);
    try {
      const res = await window.pos.collectBalance(o.id, o.balanceDue);
      if (!res.ok) setRefusal({ orderId: o.id, message: res.message });
      await refresh();
    } finally {
      setBusy(null);
    }
  }

  async function advance(o: OrderSummary) {
    const next = NEXT[o.status];
    if (!next) return;
    setBusy(o.id);
    setRefusal(null);
    try {
      const res = await window.pos.advanceOrder(o.id, next.to);
      if (!res.ok) setRefusal({ orderId: o.id, message: res.message });
      await refresh();
    } finally {
      setBusy(null);
    }
  }

  if (offline) {
    return (
      <div className="grid place-items-center gap-1 py-20 text-center text-sm text-muted-foreground">
        <p className="font-medium text-ink">Web orders are unavailable offline</p>
        <p>This queue reads live from the server — it will catch up once the till reconnects.</p>
      </div>
    );
  }

  if (orders.length === 0) {
    return <div className="grid place-items-center py-20 text-sm text-muted-foreground">No orders yet.</div>;
  }

  return (
    <div className="mx-auto max-w-3xl p-4 space-y-2">
      {orders.map((o) => {
        const next = NEXT[o.status];
        return (
          <div key={o.id} className="rounded-xl border border-border bg-card p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-mono text-sm font-bold text-ink">#{o.orderNumber}</span>
                <span className={o.source === "walkin"
                  ? "rounded-full bg-secondary px-2 py-0.5 text-xs font-medium text-ink"
                  : "rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"}>
                  {o.source === "walkin" ? "Walk-in" : "Online"}
                </span>
                <span className="text-xs text-muted-foreground">{STATUS_LABEL[o.status] ?? o.status}</span>
              </div>
              <span className="font-mono text-sm text-ink">
                {Number(o.total).toFixed(2)}
                {o.balanceDue && <span className="ml-2 text-xs font-semibold text-destructive">Balance due {Number(o.balanceDue).toFixed(2)}</span>}
              </span>
            </div>
            <div className="mt-1 flex items-center justify-between gap-2">
              <span className="truncate text-sm text-muted-foreground">
                {o.customerName} · {o.fulfillmentType === "delivery" ? "Delivery" : "Pickup"} · {o.paymentStatus}
              </span>
              {o.balanceDue && (
                <button
                  onClick={() => void collect(o)}
                  disabled={busy === o.id}
                  className="shrink-0 rounded-lg border border-primary px-3 py-1.5 text-xs font-semibold text-primary disabled:opacity-50"
                >
                  {busy === o.id ? "…" : `Collect ${Number(o.balanceDue).toFixed(2)} cash`}
                </button>
              )}
              {next && (
                <button
                  onClick={() => void advance(o)}
                  disabled={busy === o.id}
                  className="shrink-0 rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground disabled:opacity-50"
                >
                  {busy === o.id ? "…" : next.label}
                </button>
              )}
            </div>
            {refusal?.orderId === o.id && (
              <p role="alert" className="mt-2 text-sm text-destructive">
                {refusal.message}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
