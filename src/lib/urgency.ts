/**
 * Countdown sources (conversion spec §6). Pure and client-safe: a countdown
 * exists only where a live automatic offer that reaches the product has a
 * real end time within the horizon. Nothing else may produce one.
 */
import { ruleUnavailability, type PromotionRule, type RuleContext } from "./promotion-rules";

export const COUNTDOWN_HORIZON_MS = 72 * 3_600_000;

/** The earliest real end time (ISO) of a live automatic offer per product. */
export function offerEndsByProduct(rules: PromotionRule[], ctx: RuleContext, productIds: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const now = ctx.now.getTime();
  for (const r of rules) {
    if (r.code !== null || !r.endsAt || ruleUnavailability(r, ctx) !== null) continue;
    const end = new Date(r.endsAt).getTime();
    if (end <= now || end - now > COUNTDOWN_HORIZON_MS) continue;
    const reached = r.productIds === null ? productIds : productIds.filter((id) => r.productIds!.includes(id));
    for (const id of reached) {
      if (!out[id] || new Date(out[id]).getTime() > end) out[id] = new Date(end).toISOString();
    }
  }
  return out;
}

/** "5h 12m" / "12m 05s" style remaining time; null once it has passed. */
export function remaining(endsAt: string, now: Date): { hours: number; minutes: number; seconds: number } | null {
  const ms = new Date(endsAt).getTime() - now.getTime();
  if (ms <= 0) return null;
  const s = Math.floor(ms / 1000);
  return { hours: Math.floor(s / 3600), minutes: Math.floor((s % 3600) / 60), seconds: s % 60 };
}
