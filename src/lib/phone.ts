export type CountryCode = "EG" | "SA" | string;

export type PhoneValidationOptions = {
  /**
   * Accept the POS walk-in sentinel ("000000000"). POS-ONLY: the till sells to
   * anonymous customers, but a storefront/WhatsApp buyer submitting all-zeros
   * is precisely the unreachable order #173 closes — so web surfaces must never
   * pass this flag.
   */
  allowWalkInSentinel?: boolean;
};

/**
 * Egyptian mobile format:
 * national `010|011|012|015` + 8 digits, or international `+20`/`0020`
 * followed by the subscriber number WITHOUT the national leading zero
 * (`1[0125]` + 8 digits). A bare country-code form (`2012…`) is not dialable
 * and is rejected (#187 review).
 */
const EG_PHONE_RE = /^(?:01[0125]|(?:\+20|0020)1[0125])\d{8}$/;

/**
 * Saudi mobile format:
 * national `05` + 8 digits, or international `+966`/`00966` + `5` + 8 digits.
 */
const SA_PHONE_RE = /^(?:05|(?:\+966|00966)5)\d{8}$/;

/**
 * Canonicalises any human-typed phone into `<optional +><ASCII digits>`:
 *  • Arabic-Indic digits (٠-٩ / ۰-۹) → ASCII
 *  • Bidi controls and zero-width marks (routine in RTL pastes) → stripped
 *  • Every other separator (spaces, hyphens, dots, parentheses, slashes) → stripped
 * A single leading "+" survives so international prefixes stay recognisable.
 */
export function normalizePhone(raw: string): string {
  const withoutMarks = raw.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
  const asciiDigits = withoutMarks.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  // Separators go BEFORE the "+" check: a "(+20) ..." paste carries its plus
  // behind a parenthesis, and testing the raw string would strip it (#187
  // follow-up).
  const compact = asciiDigits.replace(/[^\d+]/g, "");
  const plus = compact.startsWith("+") ? "+" : "";
  return plus + compact.replace(/\D/g, "");
}

/**
 * Validates a customer phone number according to the tenant's country.
 * Supports Egypt (EG) and Saudi Arabia (SA). The POS walk-in sentinel
 * ("000000000") is accepted ONLY when `allowWalkInSentinel` is set by the
 * till's own path (#173 review). Input is normalised first (#187 review):
 * punctuation, grouping, bidi marks and Arabic-Indic digits all resolve.
 */
export function isValidCustomerPhone(
  phone: string | null | undefined,
  country: CountryCode | null | undefined,
  options?: PhoneValidationOptions,
): boolean {
  if (!phone || typeof phone !== "string") return false;
  const clean = normalizePhone(phone);
  if (!clean || clean === "+") return false;

  // POS walk-in / anonymous sentinel — opt-in only (see PhoneValidationOptions).
  if (clean === "000000000") return options?.allowWalkInSentinel === true;

  if (country === "SA") {
    return SA_PHONE_RE.test(clean);
  }

  // Default to Egypt
  return EG_PHONE_RE.test(clean);
}

/**
 * Returns localized format helper text for the customer phone input.
 */
export function getPhoneFormatHint(country: CountryCode | null | undefined, locale: "en" | "ar" = "en"): string {
  if (country === "SA") {
    return locale === "ar"
      ? "مثال: 05XXXXXXXX"
      : "e.g. 05XXXXXXXX";
  }
  return locale === "ar"
    ? "مثال: 01XXXXXXXXX"
    : "e.g. 01XXXXXXXXX";
}

/**
 * The one spelling every form of a mobile number reduces to: the national
 * number without its trunk zero ("1012345678" for 010 1234 5678, however it
 * was typed — nationally, with +20 / 0020, or as a WhatsApp id). Used to
 * recognise the same buyer across orders; never shown, never dialled.
 *
 * Empty for a blank and for the POS walk-in placeholder (all zeros), which
 * identify nobody. Mirrored by the database function `customer_phone_key`
 * (migration 0059) — `phone-key.test.ts` keeps the two in agreement.
 */
export function phoneKey(raw: string | null | undefined): string {
  const digits = normalizePhone(raw ?? "").replace(/\D/g, "").replace(/^0+/, "");
  if (/^201[0125]\d{8}$/.test(digits)) return digits.slice(2);
  if (/^9665\d{8}$/.test(digits)) return digits.slice(3);
  return digits;
}

/**
 * Every way an order can store a number whose key is `key` (`normalizePhone`
 * output: digits with an optional "+"): nationally with its trunk zero, with
 * its country code as "+…", "00…" or a bare WhatsApp id. For an Egyptian or a
 * Saudi mobile the country code is known; any other key already carries its
 * own. Lets a query find a number's orders with plain text equality on the
 * stored column, which an index can serve where `customer_phone_key()` cannot
 * (under row-level security a non-LEAKPROOF function never becomes an index
 * condition). Callers keep `customer_phone_key() = key` as the exact check.
 */
export function phoneKeySpellings(key: string): string[] {
  if (!key) return [];
  const cc = /^1[0125]\d{8}$/.test(key) ? "20" : /^5\d{8}$/.test(key) ? "966" : "";
  const international = cc ? `${cc}${key}` : key;
  return [...new Set([`0${key}`, key, `+${international}`, `00${international}`, international])];
}

/**
 * The number as WhatsApp addresses it: country code + national number, digits
 * only ("201012345678"). The country is the store's, used when the number was
 * typed nationally. Empty when there is no usable number.
 */
export function toWhatsappId(raw: string | null | undefined, country: CountryCode | null | undefined): string {
  const key = phoneKey(raw);
  if (!key) return "";
  const normalized = normalizePhone(raw ?? "");
  const digits = normalized.replace(/\D/g, "").replace(/^0+/, "");
  // Typed with its own country code — "+…", "00…", or already a WhatsApp id
  // (which is what phoneKey shortening it means): it is international as is.
  if (normalized.startsWith("+") || normalized.startsWith("00") || digits !== key) return digits;
  return `${country === "SA" ? "966" : "20"}${key}`;
}

/**
 * What to look for inside stored phone keys when someone types a number — or
 * part of one — into a search box. Returns digit runs; a key matches if it
 * contains any of them.
 *
 * A stored key has no country code and no trunk zero, but people type both,
 * sometimes together ("+20 010 1234 5678"), and often stop half-way. So a
 * leading +20 / +966 (or 0020 / 00966) is dropped along with the zero after
 * it. Without a "+" or "00" the same digits might be a country code or just
 * the middle of a number, so both readings are searched. Fewer than three
 * digits is too little to search on.
 */
export function phoneSearchFragments(query: string): string[] {
  const normalized = normalizePhone(query);
  const typed = normalized.replace(/\D/g, "");
  const international = normalized.startsWith("+") || typed.startsWith("00");
  const digits = typed.replace(/^0+/, "");
  const fragments = new Set<string>();

  for (const countryCode of ["20", "966"]) {
    if (!digits.startsWith(countryCode)) continue;
    const national = digits.slice(countryCode.length).replace(/^0+/, "");
    if (national.length >= 3) fragments.add(national);
  }
  // As typed — unless it was explicitly international and its country code was
  // recognised, in which case the country code is known not to be in any key.
  if (digits.length >= 3 && !(international && fragments.size > 0) && !(international && /^(?:20|966)/.test(digits))) {
    fragments.add(digits);
  }
  return [...fragments];
}
