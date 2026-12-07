/**
 * The shape of a promotion as every evaluator sees it — the server, the
 * storefront and the till — plus the checks that decide whether a rule is
 * live at all. Pure and client-safe: the POS reaches this through
 * `@shared/*`, so nothing here may import from `@/server`.
 *
 * Spec: docs/moai/specs/2026-12-07-coupons-promotions-design.md (§1).
 */

export const PROMOTION_TYPES = ["percentage", "fixed", "free_delivery", "buy_x_get_y", "quantity_tiers"] as const;
export type PromotionType = (typeof PROMOTION_TYPES)[number];

export const PROMOTION_CHANNELS = ["web", "whatsapp", "pos"] as const;
export type PromotionChannel = (typeof PROMOTION_CHANNELS)[number];

/** A weekly window in the tenant's timezone. `end <= start` spans midnight
 *  and belongs to the day it starts on. Days: 0 = Sunday … 6 = Saturday. */
export type WeeklyWindow = { days: number[]; start: string; end: string };

/**
 * A quantity-offer tier as every evaluator sees it (conversion spec §2). A
 * `unit_price` tier is stored as a price and RESOLVED to `amount_off` (the
 * product's base price minus the tier price) when the rules load, exactly
 * where categories become product ids — so the browser and the till never
 * need the catalog to apply it.
 */
export type QuantityTier = { minQuantity: number; kind: "percent" | "amount_off"; value: string };

/**
 * A promotion resolved for evaluation. Categories are already expanded into
 * `productIds` by the loader, so no evaluator needs the catalog tree — and
 * every evaluator sees exactly the same eligibility set.
 */
export type PromotionRule = {
  id: string;
  nameEn: string;
  nameAr: string;
  /** Null for an automatic offer; otherwise the normalised coupon code. */
  code: string | null;
  type: PromotionType;
  /** Percent for `percentage`, amount for `fixed`, percent off each reward
   *  unit for `buy_x_get_y`; null for `free_delivery`. Numeric string. */
  value: string | null;
  buyQuantity: number | null;
  getQuantity: number | null;
  /** Eligible (buy-set) products; null = the whole cart. */
  productIds: string[] | null;
  /** Buy X get Y reward set; null = the same items as `productIds`. */
  getProductIds: string[] | null;
  /** Null = every branch. */
  branchIds: string[] | null;
  channels: PromotionChannel[];
  minSubtotal: string | null;
  /** ISO instants; the window is [startsAt, endsAt). */
  startsAt: string | null;
  endsAt: string | null;
  schedule: WeeklyWindow[] | null;
  status: "active" | "paused";
  usageLimit: number | null;
  usageCount: number;
  perCustomerLimit: number | null;
  /** A coupon a cashier may apply at the till without a manager's
   *  `pos:discount` authorisation (review #3). Absent = false. */
  cashierMayApply?: boolean;
  /** `quantity_tiers` only: ascending by `minQuantity`. Absent = none. */
  tiers?: QuantityTier[] | null;
};

export type RuleContext = {
  now: Date;
  timeZone: string;
  channel: PromotionChannel;
  branchId: string;
};

export type RuleUnavailability =
  | "paused" | "not_started" | "expired" | "outside_schedule" | "wrong_channel" | "wrong_branch" | "exhausted";

/** Coupon codes are case-insensitive: stored and compared trimmed and upper-cased. */
export function normalizeCouponCode(raw: string): string {
  return raw.trim().toUpperCase();
}

/** What a code may look like — and what is looked up. 3 characters is the
 *  old minimum: codes issued under it keep working. */
export const COUPON_CODE_PATTERN = /^[A-Z0-9_-]{3,32}$/;
/** What a NEW code must look like (review #6): at least 6 characters, so a
 *  code cannot be found by trying a few thousand guesses. */
export const NEW_COUPON_CODE_PATTERN = /^[A-Z0-9_-]{6,32}$/;

const DAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/**
 * Weekday + minutes since midnight of an instant in an IANA timezone. The
 * same computation as `@/server/branches/slots` `wallClock`, restated here
 * because this module must stay importable by the till, which cannot reach
 * `src/server`.
 */
export function wallClock(date: Date, timeZone: string): { day: number; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const hour = Number(get("hour")) % 24; // some ICU versions emit "24" at midnight
  return { day: DAY_INDEX[get("weekday")], minutes: hour * 60 + Number(get("minute")) };
}

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidTime(hhmm: string): boolean {
  return TIME_PATTERN.test(hhmm);
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

/** True when `now` falls inside any window (in `timeZone`). No windows = always. */
export function withinSchedule(schedule: WeeklyWindow[] | null, now: Date, timeZone: string): boolean {
  if (!schedule || schedule.length === 0) return true;
  const { day, minutes } = wallClock(now, timeZone);
  const previousDay = (day + 6) % 7;
  return schedule.some((w) => {
    const start = toMinutes(w.start);
    const end = toMinutes(w.end);
    if (end > start) return w.days.includes(day) && minutes >= start && minutes < end;
    // Spans midnight: the evening part on the start day, the early hours on the next.
    return (w.days.includes(day) && minutes >= start) || (w.days.includes(previousDay) && minutes < end);
  });
}

/**
 * Why a rule cannot apply in this context, or null when it can. Says nothing
 * about the cart (minimum, scope) — that is the evaluator's job. `exhausted`
 * is judged from the counts the rule was loaded with; the server re-checks
 * atomically at placement.
 */
export function ruleUnavailability(rule: PromotionRule, ctx: RuleContext): RuleUnavailability | null {
  if (rule.status !== "active") return "paused";
  if (rule.startsAt && ctx.now.getTime() < new Date(rule.startsAt).getTime()) return "not_started";
  if (rule.endsAt && ctx.now.getTime() >= new Date(rule.endsAt).getTime()) return "expired";
  if (!rule.channels.includes(ctx.channel)) return "wrong_channel";
  if (rule.branchIds && rule.branchIds.length > 0 && !rule.branchIds.includes(ctx.branchId)) return "wrong_branch";
  if (rule.usageLimit !== null && rule.usageCount >= rule.usageLimit) return "exhausted";
  if (!withinSchedule(rule.schedule, ctx.now, ctx.timeZone)) return "outside_schedule";
  return null;
}

/**
 * The live quantity-offer tiers that reach one product — what the product
 * sheet shows as selectable tiers. The first live offer by id wins, as in the
 * evaluator (one quantity offer per product).
 */
export function liveQuantityTiers(rules: PromotionRule[], productId: string, ctx: RuleContext): QuantityTier[] {
  const offer = [...rules]
    .filter((r) => r.type === "quantity_tiers" && r.code === null && (r.productIds ?? []).includes(productId) && ruleUnavailability(r, ctx) === null)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  return offer?.tiers ? [...offer.tiers].sort((a, b) => a.minQuantity - b.minQuantity) : [];
}
