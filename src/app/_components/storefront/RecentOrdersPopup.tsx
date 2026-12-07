"use client";
import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/client";
import type { RecentOrderNotice } from "@/server/conversion/urgency";

const SESSION_KEY = "serveos.recentOrders.shown";
/** At most this many popups per browser session (conversion spec §6). */
export const RECENT_POPUPS_PER_SESSION = 3;
const FIRST_AFTER_MS = 15_000;
const GAP_MS = 20_000;
const VISIBLE_MS = 6_000;

/**
 * "Recently ordered" (conversion spec §6): a few real recent orders of this
 * store, product and area only. Rendered only when the store turned it on.
 */
export function RecentOrdersPopup({ slug }: { slug: string }) {
  const { t, text } = useI18n();
  const [shown, setShown] = useState<RecentOrderNotice | null>(null);

  useEffect(() => {
    let cancelled = false;
    const timers: number[] = [];
    const used = () => { try { return Number(window.sessionStorage.getItem(SESSION_KEY) ?? "0") || 0; } catch { return 0; } };
    const mark = (n: number) => { try { window.sessionStorage.setItem(SESSION_KEY, String(n)); } catch { /* ignore */ } };
    if (used() >= RECENT_POPUPS_PER_SESSION) return;
    fetch(`/api/storefront/recent-orders?slug=${encodeURIComponent(slug)}`)
      .then((r) => (r.ok ? r.json() : { notices: [] }))
      .then((d: { notices?: RecentOrderNotice[] }) => {
        if (cancelled) return;
        const notices = (d.notices ?? []).slice(0, RECENT_POPUPS_PER_SESSION - used());
        notices.forEach((n, i) => {
          const at = FIRST_AFTER_MS + i * GAP_MS;
          timers.push(window.setTimeout(() => { setShown(n); mark(used() + 1); }, at));
          timers.push(window.setTimeout(() => setShown(null), at + VISIBLE_MS));
        });
      })
      .catch(() => {});
    return () => { cancelled = true; timers.forEach((id) => window.clearTimeout(id)); };
  }, [slug]);

  if (!shown) return null;
  const product = text(shown.productNameEn, shown.productNameAr);
  const area = shown.areaNameEn ? text(shown.areaNameEn, shown.areaNameAr ?? shown.areaNameEn) : null;
  const ago = shown.minutesAgo < 60
    ? t("urgency.minutesAgo", { count: Math.max(1, shown.minutesAgo) })
    : t("urgency.hoursAgo", { count: Math.round(shown.minutesAgo / 60) });
  return (
    <div role="status" aria-live="polite" data-testid="recent-order"
      className="fixed bottom-24 start-4 z-40 max-w-xs rounded-xl border border-border bg-card px-4 py-3 text-sm shadow-lg">
      {area ? t("urgency.recentlyOrderedIn", { product, area, ago }) : t("urgency.recentlyOrdered", { product, ago })}
    </div>
  );
}
