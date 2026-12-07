"use client";
import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/client";
import { remaining } from "@/lib/urgency";

/**
 * The low-stock badge (conversion spec §6): undefined = not low; null = low,
 * the count not sent ("Low stock"); a number = the real count the store
 * chose to show ("Only 3 left").
 */
export function LowStockBadge({ count }: { count: number | null | undefined }) {
  const { t } = useI18n();
  if (count === undefined || (count !== null && count <= 0)) return null;
  return (
    <span className="text-xs font-semibold text-destructive" data-testid="low-stock">
      {count === null ? t("urgency.lowStock") : t("urgency.onlyLeft", { count })}
    </span>
  );
}

/** A countdown to a real offer's real end time; gone once it has passed. */
export function OfferCountdown({ endsAt }: { endsAt: string | undefined }) {
  const { t } = useI18n();
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    if (!endsAt) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the clock starts after mount (server renders nothing)
    setNow(new Date());
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, [endsAt]);
  if (!endsAt || !now) return null;
  const left = remaining(endsAt, now);
  if (!left) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    <p className="mt-2 text-xs font-semibold text-primary-ink" data-testid="offer-countdown">
      {t("urgency.offerEndsIn", { time: `${left.hours}:${pad(left.minutes)}:${pad(left.seconds)}` })}
    </p>
  );
}
