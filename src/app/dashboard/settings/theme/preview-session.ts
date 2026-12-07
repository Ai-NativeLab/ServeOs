/** How long before a preview link expires the open customizer renews it. */
export const PREVIEW_RENEW_MARGIN_MS = 5 * 60_000;
const SOONEST_MS = 1_000;

/** Milliseconds until the customizer should renew a link expiring at `expiresAt` (ISO). */
export function renewalDelay(expiresAt: string, now: number = Date.now()): number {
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return SOONEST_MS;
  return Math.max(SOONEST_MS, at - now - PREVIEW_RENEW_MARGIN_MS);
}
