/**
 * Source and campaign labels for the funnel (G14, spec A2). Client-safe, pure.
 *
 * A label is lower-cased, trimmed, its whitespace runs become `_`, and only
 * letters, digits, `_`, `-` and `.` are kept (any script, so an Arabic
 * campaign name survives), at most 64 characters. A value that looks like an
 * email address or a phone number is DROPPED, never stored: UTM fields are
 * free text a link author controls, and some paste contact details into them.
 */
const LABEL_MAX = 64;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
// A run of digits with the separators phone numbers are written with, holding
// nine or more digits (Egyptian mobiles have 11, Saudi 10, landlines 9+).
const PHONE_RUN = /[+(]?\d[\d\s().-]*\d/g;
const PHONE_MIN_DIGITS = 9;
const ARABIC_DIGITS = /[٠-٩۰-۹]/g;

const westernDigits = (v: string) =>
  v.replace(ARABIC_DIGITS, (d) => String((d.charCodeAt(0) & 0xf) % 10));

export function looksPersonal(value: string): boolean {
  const v = westernDigits(value.normalize("NFKC"));
  if (EMAIL.test(v)) return true;
  for (const run of v.match(PHONE_RUN) ?? []) {
    if (run.replace(/\D/g, "").length >= PHONE_MIN_DIGITS) return true;
  }
  return false;
}

function normalizeLabel(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  if (looksPersonal(value)) return null;
  const v = value.normalize("NFKC").toLowerCase().trim()
    .replace(/\s+/g, "_")
    .replace(/[^\p{L}\p{N}_.-]/gu, "")
    .replace(/_+/g, "_")
    .replace(/^[_.-]+|[_.-]+$/g, "");
  return v ? Array.from(v).slice(0, LABEL_MAX).join("") : null;
}

/** A campaign label, or null when there is none worth keeping. */
export function normalizeCampaign(value: string | null | undefined): string | null {
  return normalizeLabel(value);
}

/** A source label; `direct` when there is none worth keeping. */
export function normalizeSource(value: string | null | undefined): string {
  return normalizeLabel(value) ?? "direct";
}
