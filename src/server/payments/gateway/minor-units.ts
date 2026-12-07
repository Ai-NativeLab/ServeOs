/**
 * Money crosses the gateway boundary as INTEGER MINOR UNITS (piastres for EGP:
 * Paymob's `amount` is "expressed in cents"). Everywhere else in ServeOS money
 * is a 2-dp numeric string (`money()`), so the conversion happens here and only
 * here — and on the string's digits, never through a float multiply, because
 * `0.29 * 100` is not 29.
 */

const AMOUNT_RE = /^(\d+)(?:\.(\d{1,2}))?$/;

export function toMinorUnits(amount: string): number {
  const m = AMOUNT_RE.exec(amount);
  if (!m) throw new Error(`not a non-negative 2-dp amount: ${JSON.stringify(amount)}`);
  const whole = Number(m[1]);
  const frac = Number((m[2] ?? "").padEnd(2, "0"));
  const minor = whole * 100 + frac;
  if (!Number.isSafeInteger(minor)) throw new Error("amount out of range");
  return minor;
}

export function fromMinorUnits(minor: number): string {
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error(`not a non-negative integer of minor units: ${minor}`);
  const whole = Math.floor(minor / 100);
  const frac = minor % 100;
  return `${whole}.${String(frac).padStart(2, "0")}`;
}
