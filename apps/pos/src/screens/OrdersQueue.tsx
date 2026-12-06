import { useCallback, useEffect, useRef, useState } from "react";
import type { OrderSummary } from "../../electron/preload";
import { createChime, type Chime } from "@shared/alert-sound";
import { detectNewOnlineOrders, readQueueMuted, writeQueueMuted } from "../order/queue-alerts";

function muteStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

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

  /** The till's own mute switch for the new-order chime, remembered across
   *  restarts. Read through a ref inside refresh so toggling it does not
   *  restart the poll. */
  const [muted, setMuted] = useState(() => readQueueMuted(muteStorage()));
  const mutedRef = useRef(muted);
  const chime = useRef<Chime | null>(null);
  /** Order ids this screen has already shown; null until the first list. */
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => {
    chime.current = createChime();
    // Chromium keeps audio locked until the first touch of the window.
    const unlock = () => void chime.current?.unlock();
    window.addEventListener("pointerdown", unlock, { once: true });
    return () => window.removeEventListener("pointerdown", unlock);
  }, []);

  function toggleMuted() {
    const next = !muted;
    mutedRef.current = next;
    setMuted(next);
    writeQueueMuted(muteStorage(), next);
    // Un-muting is a gesture: use it to unlock audio and confirm the sound.
    if (!next) void chime.current?.unlock().then(() => chime.current?.play());
  }

  const refresh = useCallback(async () => {
    const next = await window.pos.getOrders();
    const detected = detectNewOnlineOrders(seen.current, next);
    seen.current = detected.seen;
    if (detected.fresh.length > 0 && !mutedRef.current) void chime.current?.play();
    setOrders(next);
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

  return (
    <div className="mx-auto max-w-3xl p-4 space-y-2">
      <div className="flex justify-end">
        <button
          type="button"
          onClick={toggleMuted}
          aria-pressed={muted}
          className="rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-ink"
        >
          {muted ? "New-order sound: off" : "New-order sound: on"}
        </button>
      </div>
      {orders.length === 0 && (
        <div className="grid place-items-center py-20 text-sm text-muted-foreground">No orders yet.</div>
      )}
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
              <span className="font-mono text-sm text-ink">{Number(o.total).toFixed(2)}</span>
            </div>
            <div className="mt-1 flex items-center justify-between gap-2">
              <span className="truncate text-sm text-muted-foreground">
                {o.customerName} · {o.fulfillmentType === "delivery" ? "Delivery" : "Pickup"} · {o.paymentStatus}
              </span>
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
