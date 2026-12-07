/**
 * Colour arithmetic for themes. Pure and client-safe.
 *
 * Corrections move a colour toward black or white in small steps and stop at
 * the first step that meets the target against every surface it is drawn on —
 * the smallest visible change that makes it readable. A scan rather than a
 * bisection because a colour lighter than a light page first LOSES contrast as
 * it darkens, then gains it; the scan finds the first readable step either way.
 */
import { contrastRatio } from "@/lib/brand-color";
import type { Hex } from "./tokens";

export { contrastRatio };

export const WHITE: Hex = "#ffffff";
export const BLACK: Hex = "#000000";
/** `--ink` in globals.css — the storefront's near-black, used for dark labels. */
export const DARK_INK: Hex = "#1a0f0a";

export const AA_TEXT = 4.5;

const STEPS = 128;

function channels(hex: Hex): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

function toHex(c: number[]): Hex {
  return `#${c.map((x) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, "0")).join("")}`;
}

/** `a` moved `t` (0–1) of the way to `b`, per channel. */
export function mix(a: Hex, b: Hex, t: number): Hex {
  const ca = channels(a);
  const cb = channels(b);
  return toHex(ca.map((x, i) => x + (cb[i] - x) * t));
}

/** True when white text reads worse on it than black does — i.e. a light colour. */
export function isLight(hex: Hex): boolean {
  return contrastRatio(hex, BLACK) > contrastRatio(hex, WHITE);
}

function minContrast(color: Hex, against: Hex[]): number {
  return Math.min(...against.map((bg) => contrastRatio(color, bg)));
}

export type Ensured = { color: Hex; ratio: number; changed: boolean };

/**
 * `color`, or the nearest shade of it that reaches `min` against every colour
 * in `against`. Moves toward black on light surfaces and toward white on dark
 * ones (decided by the first surface); if even the extreme cannot reach `min`
 * (surfaces of opposite lightness), the better extreme is returned.
 */
export function ensureContrast(color: Hex, against: Hex[], min: number = AA_TEXT): Ensured {
  const start = minContrast(color, against);
  if (start >= min) return { color, ratio: start, changed: false };
  const targets = isLight(against[0]) ? [BLACK, WHITE] : [WHITE, BLACK];
  let best: Ensured = { color, ratio: start, changed: false };
  for (const target of targets) {
    for (let i = 1; i <= STEPS; i++) {
      const candidate = mix(color, target, i / STEPS);
      const ratio = minContrast(candidate, against);
      if (ratio >= min) return { color: candidate, ratio, changed: true };
      if (ratio > best.ratio) best = { color: candidate, ratio, changed: true };
    }
  }
  return best;
}

/** White or the dark ink, whichever reads better on `fill`. */
export function labelFor(fill: Hex): Hex {
  return contrastRatio(fill, WHITE) >= contrastRatio(fill, DARK_INK) ? WHITE : DARK_INK;
}

/**
 * A fill colour and its label such that the label reaches `min`. When neither
 * white nor the ink does (a mid-tone), the fill is shaded the smallest amount
 * — darker under a white label, lighter under a dark one.
 */
export function readableFill(fill: Hex, min: number = AA_TEXT): { fill: Hex; label: Hex; ratio: number; changed: boolean } {
  const label = labelFor(fill);
  const ratio = contrastRatio(fill, label);
  if (ratio >= min) return { fill, label, ratio, changed: false };
  const target = label === WHITE ? BLACK : WHITE;
  for (let i = 1; i <= STEPS; i++) {
    const candidate = mix(fill, target, i / STEPS);
    const r = contrastRatio(candidate, label);
    if (r >= min) return { fill: candidate, label, ratio: r, changed: true };
  }
  return { fill: target, label, ratio: contrastRatio(target, label), changed: true };
}
