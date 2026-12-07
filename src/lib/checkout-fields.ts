/**
 * The checkout field registry's rules (G4, #226) — pure and client-safe, so the
 * storefront form and `/api/orders` judge a submission with the same code.
 * Storage and the dashboard live in `@/server/checkout-config`; the design is
 * `docs/moai/specs/2026-12-08-checkout-config-design.md`.
 */
import { en } from "./i18n/en";
import { ar } from "./i18n/ar";
import { isValidCustomerPhone, normalizePhone, type CountryCode } from "./phone";

export const CHECKOUT_FIELD_KEYS = [
  "name", "phone", "notes", "phone2", "email", "national_address", "custom_1", "custom_2", "custom_3",
] as const;
export type CheckoutFieldKey = (typeof CHECKOUT_FIELD_KEYS)[number];

/** How a field's answer is checked and which input the form renders. */
export type CheckoutFieldKind = "name" | "phone" | "notes" | "email" | "national_address" | "text";

/**
 * Order field limits. Name, phone and email match `FIELD_LIMITS` in
 * `src/app/subscribe/enquiry-input.ts`; ordering had no limits of its own.
 */
export const CHECKOUT_FIELD_LIMITS = {
  name: 120, phone: 40, email: 254, notes: 500, text: 200, nationalAddress: 8, label: 60, placeholder: 80,
} as const;

/** A stored `checkout_fields` row, as the rules need it. */
export type CheckoutFieldRow = {
  key: string;
  labelEn: string | null;
  labelAr: string | null;
  placeholderEn: string | null;
  placeholderAr: string | null;
  required: boolean;
  active: boolean;
  position: number;
  /** `email` only: the merchant designated this field as the tax-receipt
   *  address (spec §2). Absent/false = it is a contact address and nothing more. */
  receiptEmail?: boolean;
};

export type ResolvedCheckoutField = CheckoutFieldRow & {
  key: CheckoutFieldKey;
  kind: CheckoutFieldKind;
  /** Name and phone: always on and required; the dashboard locks their toggles. */
  locked: boolean;
};

/** One answer as the order keeps it — the label as the shopper saw it. */
export type CheckoutAnswer = { key: CheckoutFieldKey; labelEn: string; labelAr: string; value: string };

const KIND: Record<CheckoutFieldKey, CheckoutFieldKind> = {
  name: "name", phone: "phone", notes: "notes", phone2: "phone", email: "email",
  national_address: "national_address", custom_1: "text", custom_2: "text", custom_3: "text",
};

/** The fields with their own order columns; every other answer goes to `orders.checkout_answers`. */
export const COLUMN_FIELDS: ReadonlySet<CheckoutFieldKey> = new Set(["name", "phone", "notes"]);

const DEFAULTS: Record<CheckoutFieldKey, { active: boolean; required: boolean; position: number }> = {
  name: { active: true, required: true, position: 1 },
  phone: { active: true, required: true, position: 2 },
  notes: { active: true, required: false, position: 3 },
  phone2: { active: false, required: false, position: 4 },
  email: { active: false, required: false, position: 5 },
  national_address: { active: false, required: false, position: 6 },
  custom_1: { active: false, required: false, position: 7 },
  custom_2: { active: false, required: false, position: 8 },
  custom_3: { active: false, required: false, position: 9 },
};

/** The dictionary entry for each built-in label. Custom fields always carry their own. */
const LABEL_KEYS = {
  name: "checkout.name", phone: "checkout.phone", notes: "checkout.fieldNotes", phone2: "checkout.phone2",
  email: "checkout.contactEmail", national_address: "checkout.nationalAddress",
  custom_1: "checkout.customField", custom_2: "checkout.customField", custom_3: "checkout.customField",
} as const satisfies Record<CheckoutFieldKey, keyof typeof en>;

export function isCheckoutFieldKey(key: unknown): key is CheckoutFieldKey {
  return typeof key === "string" && (CHECKOUT_FIELD_KEYS as readonly string[]).includes(key);
}

const isLocked = (key: CheckoutFieldKey) => key === "name" || key === "phone";
const isCustom = (key: CheckoutFieldKey) => key.startsWith("custom_");
const offeredIn = (key: CheckoutFieldKey, country: CountryCode) => key !== "national_address" || country === "SA";

/**
 * Every field this store can use, defaults overlaid with the merchant's rows,
 * sorted for rendering (position, then the built-in order). Defensive about
 * rows the service would never write: a locked field is forced on and
 * required, and a custom field with a missing label stays off.
 */
export function resolveCheckoutFields(rows: CheckoutFieldRow[], country: CountryCode): ResolvedCheckoutField[] {
  const byKey = new Map(rows.filter((r) => isCheckoutFieldKey(r.key)).map((r) => [r.key as CheckoutFieldKey, r]));
  return CHECKOUT_FIELD_KEYS.filter((key) => offeredIn(key, country))
    .map((key): ResolvedCheckoutField => {
      const d = DEFAULTS[key];
      const r = byKey.get(key);
      const base: ResolvedCheckoutField = {
        key, kind: KIND[key], locked: isLocked(key),
        labelEn: r?.labelEn ?? null, labelAr: r?.labelAr ?? null,
        placeholderEn: r?.placeholderEn ?? null, placeholderAr: r?.placeholderAr ?? null,
        active: r?.active ?? d.active, required: r?.required ?? d.required, position: r?.position ?? d.position,
        receiptEmail: key === "email" && r?.receiptEmail === true,
      };
      if (base.locked) return { ...base, active: true, required: true };
      if (isCustom(key) && (!base.labelEn || !base.labelAr)) return { ...base, active: false };
      return base;
    })
    .sort((a, b) => a.position - b.position || DEFAULTS[a.key].position - DEFAULTS[b.key].position);
}

/** The label the shopper sees: the merchant's, else the built-in one. */
export function checkoutFieldLabel(field: Pick<ResolvedCheckoutField, "key" | "labelEn" | "labelAr">, locale: "en" | "ar"): string {
  const own = locale === "ar" ? field.labelAr : field.labelEn;
  if (own) return own;
  return (locale === "ar" ? ar : en)[LABEL_KEYS[field.key]];
}

export class CheckoutFieldConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckoutFieldConfigError";
  }
}

export type CheckoutFieldConfigInput = {
  key: string;
  labelEn?: string | null; labelAr?: string | null;
  placeholderEn?: string | null; placeholderAr?: string | null;
  required?: boolean; active?: boolean;
  receiptEmail?: boolean;
};

/** What the dashboard may save for one field. Throws `CheckoutFieldConfigError` with a merchant-facing message. */
export function normalizeFieldConfig(input: CheckoutFieldConfigInput, country: CountryCode) {
  if (!isCheckoutFieldKey(input.key)) throw new CheckoutFieldConfigError("Unknown checkout field");
  const key = input.key;
  const text = (v: string | null | undefined, max: number, what: string) => {
    const s = (v ?? "").trim();
    if (s.length > max) throw new CheckoutFieldConfigError(`${what} must be ${max} characters or fewer`);
    return s || null;
  };
  const labelEn = text(input.labelEn, CHECKOUT_FIELD_LIMITS.label, "A label");
  const labelAr = text(input.labelAr, CHECKOUT_FIELD_LIMITS.label, "A label");
  const placeholderEn = text(input.placeholderEn, CHECKOUT_FIELD_LIMITS.placeholder, "A placeholder");
  const placeholderAr = text(input.placeholderAr, CHECKOUT_FIELD_LIMITS.placeholder, "A placeholder");
  const active = input.active ?? DEFAULTS[key].active;
  const required = input.required ?? DEFAULTS[key].required;
  if (isLocked(key) && (!active || !required)) {
    throw new CheckoutFieldConfigError("Name and phone are always shown and always required");
  }
  if (key === "national_address" && country !== "SA" && active) {
    throw new CheckoutFieldConfigError("The national address is for Saudi stores only");
  }
  if (isCustom(key) && active && (!labelEn || !labelAr)) {
    throw new CheckoutFieldConfigError("A custom field needs an English and an Arabic label before it can be shown");
  }
  const receiptEmail = input.receiptEmail === true;
  if (receiptEmail && key !== "email") {
    throw new CheckoutFieldConfigError("Only the email field can be the tax-receipt email");
  }
  return { key, labelEn, labelAr, placeholderEn, placeholderAr, active, required, receiptEmail };
}

/**
 * Where an ETA tax receipt is sent (spec §2). Only from the store's `email`
 * field when the merchant DESIGNATED it the receipt email and it is shown;
 * otherwise only from the checkout's own fixed tax-receipt input. A field the
 * merchant merely relabelled ("Gift recipient's email") is never used: the
 * address it holds may not be the buyer's. The form and the order route both
 * decide with this.
 */
export function taxReceiptEmail(
  fields: ResolvedCheckoutField[], answers: Partial<Record<string, unknown>>, fixedInput: string | undefined,
): { source: "registry" | "fixed"; value: string | undefined } {
  const designated = fields.find((f) => f.key === "email" && f.active && f.receiptEmail);
  if (designated) {
    const v = answers.email;
    return { source: "registry", value: typeof v === "string" ? v : undefined };
  }
  return { source: "fixed", value: fixedInput };
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const NATIONAL_ADDRESS = /^[A-Z]{4}\d{4}$/;

function limitFor(kind: CheckoutFieldKind): number {
  switch (kind) {
    case "name": return CHECKOUT_FIELD_LIMITS.name;
    case "phone": return CHECKOUT_FIELD_LIMITS.phone;
    case "email": return CHECKOUT_FIELD_LIMITS.email;
    case "notes": return CHECKOUT_FIELD_LIMITS.notes;
    case "national_address": return 32; // before spaces are removed
    case "text": return CHECKOUT_FIELD_LIMITS.text;
  }
}

export type CheckoutFieldRefusal = { ok: false; key: CheckoutFieldKey; reason: "required" | "invalid" | "too_long" };
export type CheckoutValidation =
  | { ok: true; values: Partial<Record<CheckoutFieldKey, string>>; answers: CheckoutAnswer[] }
  | CheckoutFieldRefusal;

/**
 * Judges one submission against the store's fields. `input` is keyed by field
 * key (`name`, `phone`, `notes` included). Answers to switched-off fields and
 * non-string values are dropped. The main phone's FORMAT is not judged here —
 * `placeOrder` does that, with its own country-worded refusal; a second phone is.
 */
export function validateCheckoutAnswers(
  fields: ResolvedCheckoutField[], input: Record<string, unknown>, country: CountryCode,
): CheckoutValidation {
  const values: Partial<Record<CheckoutFieldKey, string>> = {};
  const answers: CheckoutAnswer[] = [];
  for (const f of fields) {
    if (!f.active) continue;
    const raw = input[f.key];
    let v = typeof raw === "string" ? raw.trim() : "";
    if (!v) {
      if (f.required) return { ok: false, key: f.key, reason: "required" };
      continue;
    }
    if (v.length > limitFor(f.kind)) return { ok: false, key: f.key, reason: "too_long" };
    if (f.kind === "email" && !EMAIL_SHAPE.test(v)) return { ok: false, key: f.key, reason: "invalid" };
    if (f.kind === "phone" && f.key !== "phone") {
      if (!isValidCustomerPhone(v, country)) return { ok: false, key: f.key, reason: "invalid" };
      // Stored like the main phone (`placeOrder` normalises that one).
      v = normalizePhone(v);
    }
    if (f.kind === "national_address") {
      v = v.replace(/\s+/g, "").toUpperCase();
      if (!NATIONAL_ADDRESS.test(v)) return { ok: false, key: f.key, reason: "invalid" };
    }
    values[f.key] = v;
    if (!COLUMN_FIELDS.has(f.key)) {
      answers.push({ key: f.key, labelEn: checkoutFieldLabel(f, "en"), labelAr: checkoutFieldLabel(f, "ar"), value: v });
    }
  }
  return { ok: true, values, answers };
}

/**
 * A missed order's captured answers, judged against the store's CURRENT
 * fields (missed-orders review) — at capture and again at conversion. Kept:
 * answers to non-column fields switched on now, the first per key, that pass
 * that field's rules (length, shape, normalisation), relabelled with today's
 * labels. Notes only while the notes field is on. Nothing is ever refused —
 * a bad answer is just dropped; required-ness is not judged here.
 */
export function sanitizeCapturedAnswers(
  fields: ResolvedCheckoutField[], captured: { answers?: unknown; notes?: unknown }, country: CountryCode,
): { answers: CheckoutAnswer[]; notes: string | null } {
  const optional = (f: ResolvedCheckoutField) => ({ ...f, required: false });
  const seen = new Set<string>();
  const answers: CheckoutAnswer[] = [];
  for (const a of Array.isArray(captured.answers) ? captured.answers.slice(0, CHECKOUT_FIELD_KEYS.length * 2) : []) {
    if (typeof a !== "object" || a === null) continue;
    const { key, value } = a as Record<string, unknown>;
    if (!isCheckoutFieldKey(key) || COLUMN_FIELDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    const field = fields.find((f) => f.key === key && f.active);
    if (!field) continue;
    const r = validateCheckoutAnswers([optional(field)], { [key]: value }, country);
    if (r.ok) answers.push(...r.answers);
  }
  const notesField = fields.find((f) => f.key === "notes" && f.active);
  const n = notesField ? validateCheckoutAnswers([optional(notesField)], { notes: captured.notes }, country) : null;
  return { answers, notes: n?.ok ? (n.values.notes ?? null) : null };
}
