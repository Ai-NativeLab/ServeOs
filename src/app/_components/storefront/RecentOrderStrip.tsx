"use client";
import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/client";
import { loadRecentOrders, recentOrderStatusKey, updateRecentOrderStatus, type RecentOrder } from "../recent-orders";

export function RecentOrderStrip({ slug }: { slug: string }) {
  const [orders, setOrders] = useState<RecentOrder[]>([]);
  const { t } = useI18n();

  useEffect(() => {
    const current = loadRecentOrders();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrating client-only localStorage after mount (server renders empty)
    setOrders(current);
    // Refresh each entry's status once per page view; prune on the next load.
    current.forEach((o) => {
      fetch(`/api/orders/${o.token}/status?slug=${encodeURIComponent(slug)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d?.status && updateRecentOrderStatus(o.token, d.status, d.fulfillmentType))
        .catch(() => {});
    });
  }, [slug]);

  if (orders.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 px-4 pt-4 sm:px-6">
      {orders.map((o) => {
        const statusKey = recentOrderStatusKey(o);
        return (
        <a
          key={o.token}
          href={`/order/${o.token}`}
          className="card-lift flex items-center justify-between gap-3 rounded-full border border-border bg-card px-4 py-2.5 text-sm hover:shadow-[var(--shadow-card-hover)]"
        >
          <span className="font-sans font-semibold text-ink">{t("recent.yourOrder", { number: o.orderNumber })}</span>
          <span className="capitalize text-muted-foreground">
            {statusKey ? t(statusKey) : t("recent.view")}{" "}
            <span aria-hidden className="inline-block rtl:-scale-x-100">→</span>
          </span>
        </a>
        );
      })}
    </div>
  );
}
