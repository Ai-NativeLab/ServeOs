import type { PromotionInput } from "@/server/promotions";
import { PROMOTION_CHANNELS, PROMOTION_TYPES, type PromotionChannel, type PromotionType, type WeeklyWindow } from "@/lib/promotion-rules";

/**
 * The dashboard form → service input. Shape only: every rule (ranges,
 * windows, coupon-only per-customer limits, ids belonging to the tenant) is
 * the service's, so a hand-crafted POST is held to the same checks.
 *
 * Dates arrive as `datetime-local` values meaning the store's wall clock, so
 * "starts 09:00" is 09:00 at the store, not on the server. With the store's
 * `timeZone` (what the actions pass) each date is converted at ITS OWN offset
 * from the timezone database — a July date entered in December gets Cairo's
 * summer offset (review #7). Without one, the page's hidden
 * `tzOffsetMinutes` is the fallback.
 */
export function parsePromotionForm(form: FormData, timeZone?: string): PromotionInput {
  const str = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" ? v.trim() : "";
  };
  const optInt = (k: string) => (str(k) === "" ? null : Number(str(k)));
  const all = (k: string) => form.getAll(k).filter((v): v is string => typeof v === "string" && v !== "");
  const offsetMinutes = Number(str("tzOffsetMinutes") || "0");
  const localDate = (k: string): Date | null => {
    const v = str(k);
    if (!v) return null;
    if (timeZone) return zonedWallTimeToInstant(v, timeZone);
    const asUtc = new Date(`${v}:00Z`);
    return Number.isNaN(asUtc.getTime()) ? new Date(NaN) : new Date(asUtc.getTime() - offsetMinutes * 60_000);
  };
  const type = (PROMOTION_TYPES as readonly string[]).includes(str("type")) ? (str("type") as PromotionType) : ("percentage" as const);

  let schedule: WeeklyWindow[] | null = null;
  const days = all("scheduleDays").map(Number);
  if (days.length > 0 || str("scheduleStart") || str("scheduleEnd")) {
    schedule = [{ days, start: str("scheduleStart"), end: str("scheduleEnd") }];
  }

  return {
    nameEn: str("nameEn"),
    nameAr: str("nameAr"),
    code: str("code") || null,
    type,
    value: str("value") || null,
    buyQuantity: optInt("buyQuantity"),
    getQuantity: optInt("getQuantity"),
    productIds: all("productIds"),
    categoryIds: all("categoryIds"),
    getProductIds: all("getProductIds"),
    getCategoryIds: all("getCategoryIds"),
    branchIds: all("branchIds"),
    channels: all("channels").filter((c): c is PromotionChannel => (PROMOTION_CHANNELS as readonly string[]).includes(c)),
    minSubtotal: str("minSubtotal") || null,
    startsAt: localDate("startsAt"),
    endsAt: localDate("endsAt"),
    schedule,
    usageLimit: optInt("usageLimit"),
    perCustomerLimit: optInt("perCustomerLimit"),
    status: str("status") === "paused" ? "paused" : "active",
    cashierMayApply: str("cashierMayApply") !== "",
    tiers: type === "quantity_tiers" ? parseTiers(str) : null,
  };
}

export const TIER_ROWS = 5;

/** A quantity offer's tier rows (#237): one kind for all, blank rows skipped. */
function parseTiers(str: (k: string) => string): NonNullable<PromotionInput["tiers"]> {
  const kind = str("tierKind") === "unit_price" ? "unit_price" : "percent";
  const tiers: NonNullable<PromotionInput["tiers"]> = [];
  for (let i = 0; i < TIER_ROWS; i++) {
    if (str(`tierMin_${i}`) === "" && str(`tierValue_${i}`) === "") continue;
    tiers.push({ minQuantity: Number(str(`tierMin_${i}`)), kind, value: str(`tierValue_${i}`) });
  }
  return tiers;
}

/** A stored instant as the `datetime-local` value the store's clock shows. */
export function toLocalInput(at: Date | null, offsetMinutes: number): string {
  if (!at) return "";
  return new Date(at.getTime() + offsetMinutes * 60_000).toISOString().slice(0, 16);
}

/** The timezone's UTC offset at `at`, in minutes east of UTC. */
export function tzOffsetMinutes(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return Math.round((asUtc - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

/**
 * A `datetime-local` value ("2027-07-01T09:00") read as wall-clock time in
 * `timeZone`, as an instant. The offset is the zone's offset AT that moment
 * (looked up twice, so a date on the far side of a daylight-saving change
 * gets its own offset, not today's). Invalid input gives an invalid Date.
 */
export function zonedWallTimeToInstant(value: string, timeZone: string): Date {
  const wall = new Date(`${value}:00Z`).getTime();
  if (Number.isNaN(wall)) return new Date(NaN);
  const first = wall - tzOffsetMinutes(timeZone, new Date(wall)) * 60_000;
  return new Date(wall - tzOffsetMinutes(timeZone, new Date(first)) * 60_000);
}

/** A stored instant as the `datetime-local` value the store's clock showed
 *  AT THAT INSTANT — its own offset, across daylight-saving changes. */
export function toZonedInput(at: Date | null, timeZone: string): string {
  if (!at) return "";
  return toLocalInput(at, tzOffsetMinutes(timeZone, at));
}
