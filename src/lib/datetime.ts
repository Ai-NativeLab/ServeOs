/** "Tue 18:30" in the given IANA timezone. */
export function formatSlotLabel(date: Date, timeZone: string): string {
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short" }).format(date);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone, hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date);
  return `${weekday} ${time}`;
}

/** "Tue 7 Jul, 18:30" in the given IANA timezone. */
export function formatDayTime(date: Date, timeZone: string): string {
  const day = new Intl.DateTimeFormat("en-GB", {
    timeZone, weekday: "short", day: "numeric", month: "short",
  }).format(date);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone, hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date);
  return `${day}, ${time}`;
}

/** The UTC offset, in milliseconds, that `timeZone` has at `instant`. */
function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * The instant the current calendar month began where the tenant is: local
 * midnight on the 1st in `timeZone`. "This month's orders" is a statement about
 * the merchant's month — a Riyadh tenant's 1 April starts three hours before
 * UTC's — so monthly usage is keyed by this, not by the server's clock.
 *
 * The offset is taken on the 1st itself, so a daylight-saving change during the
 * month does not move the boundary. An unknown zone falls back to UTC rather
 * than throwing: a mis-typed tenant time zone must not stop orders metering.
 */
export function startOfMonthInTimeZone(now: Date, timeZone: string): Date {
  try {
    const local = new Date(now.getTime() + zoneOffsetMs(now, timeZone));
    const wallMidnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1);
    // The offset at the boundary is a fixed point of "wall = instant + offset";
    // two passes settle it even when the first guess straddles a DST change.
    let instant = wallMidnight - zoneOffsetMs(new Date(wallMidnight), timeZone);
    instant = wallMidnight - zoneOffsetMs(new Date(instant), timeZone);
    return new Date(instant);
  } catch {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  }
}
