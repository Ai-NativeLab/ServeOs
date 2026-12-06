/** "Tue 18:30" in the given IANA timezone. */
export function formatSlotLabel(date: Date, timeZone: string): string {
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short" }).format(date);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone, hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date);
  return `${weekday} ${time}`;
}

/** "Tue 7 Jul, 18:30" in the given IANA timezone — or, with `locale: "ar"`,
 *  the same in Arabic words with Latin digits ("الثلاثاء 7 يوليو، 18:30"). */
export function formatDayTime(date: Date, timeZone: string, locale: "en" | "ar" = "en"): string {
  if (locale === "ar") {
    const day = new Intl.DateTimeFormat("ar-EG-u-nu-latn", {
      timeZone, weekday: "long", day: "numeric", month: "long",
    }).format(date);
    const time = new Intl.DateTimeFormat("en-GB", {
      timeZone, hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(date);
    return `${day}، ${time}`;
  }
  const day = new Intl.DateTimeFormat("en-GB", {
    timeZone, weekday: "short", day: "numeric", month: "short",
  }).format(date);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone, hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date);
  return `${day}, ${time}`;
}
