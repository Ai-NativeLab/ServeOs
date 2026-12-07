/**
 * Courier event times are the courier's word (or an attacker's, for a forged
 * webhook that got past verification). They order events — a late one is
 * stale — so a wildly wrong time must not reach the database as is (review
 * item 2): a seconds value read as milliseconds dates an event to 1970, and a
 * far-future time would make every real event after it "stale".
 *
 * The window: no more than EVENT_PAST_WINDOW_MS before now (generous: Bosta's
 * own sample payload is from 2023, and a delayed redelivery is still history,
 * not 1970) and no more than EVENT_FUTURE_SKEW_MS after now; a later time is
 * read as now.
 */
export const EVENT_PAST_WINDOW_MS = 2 * 365 * 24 * 60 * 60 * 1000;
export const EVENT_FUTURE_SKEW_MS = 5 * 60 * 1000;

export function clampEventTime(at: Date, now: Date = new Date()): Date {
  const t = at.getTime();
  if (!Number.isFinite(t)) return now;
  if (t > now.getTime() + EVENT_FUTURE_SKEW_MS) return now;
  const floor = now.getTime() - EVENT_PAST_WINDOW_MS;
  return t < floor ? new Date(floor) : at;
}

/**
 * An epoch number in seconds or milliseconds, told apart by magnitude: below
 * 10^11 it is seconds (10^11 ms is 1973; 10^11 s is the year 5138). Bosta's
 * webhook sample (`"timeStamp": 1689252908261`) is milliseconds; its docs name
 * no unit, so seconds are accepted too. Null for anything not a positive number.
 */
export function epochToDate(value: unknown): Date | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n < 1e11 ? n * 1000 : n);
}
