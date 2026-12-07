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

/** Country calling codes of the markets we serve, longest first. */
const CALLING_CODES = ["966", "20"];

/**
 * The part of a phone number that is the SAME however it was written: the
 * subscriber number without an international prefix (`+20`, `0020`, `+966`,
 * `00966`) or the national trunk `0`. `+201012345678`, `00201012345678` and
 * `01012345678` all give `1012345678`. For phone SEARCH (#227 review): stored
 * numbers keep whichever form the customer used, and every form contains this
 * core, so `LIKE %core%` finds the number however either side was written.
 *
 * Takes `normalizePhone` output. A short fragment is returned as its digits:
 * stripping a leading 0 from "0101" would widen a search nobody asked to widen.
 */
export function phoneSearchCore(normalized: string): string {
  const international = normalized.startsWith("+") || normalized.startsWith("00");
  let digits = normalized.replace(/^\+/, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (international) {
    const code = CALLING_CODES.find((c) => digits.startsWith(c) && digits.length - c.length >= 8);
    if (code) return digits.slice(code.length);
  }
  if (digits.startsWith("0") && digits.length >= 9) return digits.slice(1);
  return digits;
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
