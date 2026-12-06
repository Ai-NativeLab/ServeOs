// src/server/analytics/platform.ts
import { sql } from "drizzle-orm";
import { db } from "@/db/client";

export type SignupPoint = { day: string; count: number };
export async function getPlatformSignups(days: number): Promise<SignupPoint[]> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const { rows } = await db.execute<{ day: string; count: string }>(sql`
    SELECT (created_at AT TIME ZONE 'UTC')::date AS day, COUNT(*) AS count
    FROM tenants WHERE created_at >= ${since}
    GROUP BY day ORDER BY day
  `);
  return rows.map((r) => ({ day: r.day, count: Number(r.count) }));
}

export type StatusCount = { status: string; count: number };
export async function getTenantsByStatus(): Promise<StatusCount[]> {
  const { rows } = await db.execute<{ status: string; count: string }>(sql`
    SELECT status, COUNT(*) AS count FROM tenants GROUP BY status
  `);
  return rows.map((r) => ({ status: r.status, count: Number(r.count) }));
}

/**
 * PLATFORM MRR — what it is, since the old figure was none of these things.
 *
 * It used to sum every `active` OR `trialing` subscription's list price: a
 * trial that had paid nothing counted as revenue at full price, and a tenant
 * who had paid for a year at a discount counted at the undiscounted monthly
 * price.
 *
 * It is now read from CONFIRMED INVOICES, which are the only record of money:
 *
 *   a paid invoice contributes  (amount + credit) / term_months
 *   to every moment inside      [period_start, period_end)
 *
 * `credit` is unused paid time carried into an upgrade invoice from the plan it
 * replaced. That money WAS received — on the superseded invoice, whose period
 * the upgrade closed — so the upgraded plan counts at its full price, not at
 * the smaller amount the upgrade invoice asked for.
 *
 * `period_*` is stamped when the invoice is confirmed (billing/service.ts), so
 * an annual invoice spreads over its twelve months, an unpaid trial contributes
 * nothing, and a subscription an admin forced active without an invoice is not
 * revenue. An upgrade or a cancellation closes the superseded invoice's period
 * at that moment, so nothing is counted twice or after it ended.
 *
 * PER CURRENCY, never summed across: 39 SAR plus 499 EGP is not 538 of
 * anything. The default is EGP, the platform's home currency.
 */
const round2 = (n: number) => Math.round(n * 100) / 100;

export type CurrencyMrr = { currency: string; mrr: number };

/** Current MRR for every currency that has any, largest first. */
export async function getPlatformMrrByCurrency(): Promise<CurrencyMrr[]> {
  const { rows } = await db.execute<{ currency: string; mrr: string }>(sql`
    SELECT i.currency, SUM((i.amount::numeric + i.credit::numeric) / GREATEST(i.term_months, 1)) AS mrr
    FROM invoices i
    JOIN subscriptions s ON s.id = i.subscription_id
    WHERE i.status = 'paid'
      AND i.period_start <= now() AND i.period_end > now()
      AND s.status = 'active'
    GROUP BY i.currency
    ORDER BY i.currency
  `);
  return rows.map((r) => ({ currency: r.currency, mrr: round2(Number(r.mrr)) }));
}

export async function getPlatformMrr(currency = "EGP"): Promise<number> {
  return (await getPlatformMrrByCurrency()).find((r) => r.currency === currency)?.mrr ?? 0;
}

export type MrrPoint = { day: string; mrr: number };
/**
 * MRR at the same time of day on each day of the window, ending now.
 *
 * TRUE HISTORY, not today's book projected backwards: each point is the paid
 * invoices whose stored period covered THAT day, whatever the subscription's
 * status is now. A subscription that has since lapsed still shows on the days
 * it was paid for; the old query evaluated today's `status` for every past day
 * and so erased it from its own history.
 *
 * The series is anchored on one `now` taken here and passed in, so its last
 * point is exactly "now" and agrees with getPlatformMrr.
 *
 * `d.day` is cast to a date because generate_series yields timestamptz, which
 * would otherwise render as a full timestamp on the chart axis while the
 * sibling signups series shows clean dates on the same screen.
 */
export async function getPlatformMrrTrend(days: number, currency = "EGP"): Promise<MrrPoint[]> {
  const now = new Date();
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const { rows } = await db.execute<{ day: string; mrr: string }>(sql`
    SELECT (d.day AT TIME ZONE 'UTC')::date AS day,
           COALESCE(SUM((i.amount::numeric + i.credit::numeric) / GREATEST(i.term_months, 1)), 0) AS mrr
    FROM generate_series(${since}::timestamptz, ${now}::timestamptz, '1 day') AS d(day)
    LEFT JOIN invoices i
      ON i.status = 'paid' AND i.currency = ${currency}
     AND i.period_start <= d.day AND i.period_end > d.day
    GROUP BY d.day ORDER BY d.day
  `);
  return rows.map((r) => ({ day: r.day, mrr: round2(Number(r.mrr)) }));
}

export type MrrTrend = { currency: string; points: MrrPoint[] };

/**
 * The MRR trend for EVERY currency that has ever had paid revenue — one series
 * each, never summed. The home currency (EGP) is always present, so the chart
 * has something to draw before the first payment.
 */
export async function getPlatformMrrTrends(days: number): Promise<MrrTrend[]> {
  const { rows } = await db.execute<{ currency: string }>(sql`
    SELECT DISTINCT currency FROM invoices WHERE status = 'paid' AND period_start IS NOT NULL
  `);
  const currencies = [...new Set(["EGP", ...rows.map((r) => r.currency)])].sort();
  return Promise.all(currencies.map(async (currency) => ({ currency, points: await getPlatformMrrTrend(days, currency) })));
}

export async function getTrialsEndingSoon(days: number): Promise<number> {
  const until = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const { rows } = await db.execute<{ count: string }>(sql`
    SELECT COUNT(*) AS count FROM subscriptions
    WHERE status = 'trialing' AND trial_ends_at IS NOT NULL AND trial_ends_at <= ${until}
  `);
  return Number(rows[0]?.count ?? 0);
}
