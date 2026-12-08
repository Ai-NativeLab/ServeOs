/**
 * Reconciliation does all of its arithmetic in INTEGER MINOR UNITS (piastres).
 * Stored money is a `numeric` string (`money()`, 2 dp; cash movements are
 * signed), so it is converted once, here, on the digits — never through a
 * float multiply, because `0.29 * 100` is not 29.
 *
 * A stored value with more than two decimals (Postgres `numeric` allows it,
 * though `money()` never writes one) is rounded half away from zero at the
 * second decimal, on the digits.
 */
const NUMERIC_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;

export function toMinor(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const text = typeof value === "number" ? String(value) : value.trim();
  const m = NUMERIC_RE.exec(text);
  if (!m) throw new Error(`not a finite decimal amount: ${JSON.stringify(value)}`);
  const [, sign, whole, fracRaw = ""] = m;
  const frac2 = Number(fracRaw.slice(0, 2).padEnd(2, "0"));
  const roundUp = fracRaw.length > 2 && Number(fracRaw[2]) >= 5 ? 1 : 0;
  const minor = Number(whole) * 100 + frac2 + roundUp;
  if (!Number.isSafeInteger(minor)) throw new Error("amount out of range");
  return sign === "-" ? -minor : minor;
}

/** Display form, signed, 2 dp: 12345 → "123.45", -2000 → "-20.00". */
export function formatMinor(minor: number): string {
  if (!Number.isSafeInteger(minor)) throw new Error(`not an integer of minor units: ${minor}`);
  const abs = Math.abs(minor);
  return `${minor < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** A tie within ±1 minor unit is not an exception (design Part B, "Rounding"). */
export const TIE_TOLERANCE_MINOR = 1;

export function ties(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) <= TIE_TOLERANCE_MINOR;
}
