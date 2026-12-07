/**
 * The clocks of an online payment (addendum §A5), in one place.
 *
 *   order placed ──► payment_due_at (the store's window)
 *   each attempt's gateway window ends strictly BEFORE payment_due_at
 *   (GATEWAY_WINDOW_MARGIN_MS), so the gateway stops accepting a payment
 *   before we stop waiting for one;
 *   then PAYMENT_GRACE_MS after an attempt's gateway window ends, the
 *   gateway's callback for a payment made at the last second may still be on
 *   its way — the order is NOT expired while such an attempt is that young.
 */

/** How long after an attempt's gateway window ends its callback may still arrive. */
export const PAYMENT_GRACE_MS = 15 * 60_000;

/** The gateway's window for an attempt closes at least this long before the order's deadline. */
export const GATEWAY_WINDOW_MARGIN_MS = 2 * 60_000;

/** The shortest gateway window worth sending a shopper to. Less than this left: the order can no longer be paid. */
export const MIN_GATEWAY_WINDOW_MS = 60_000;

/**
 * Whether an attempt may still be paid at the gateway, or have been paid with
 * its callback not yet here. `expiresAt` is the gateway window we sent; an
 * attempt from before it was stored falls back to the order's deadline.
 */
export function attemptInFlight(
  attempt: { status: string; expiresAt: Date | null },
  orderDueAt: Date | null,
  now: Date,
): boolean {
  if (attempt.status !== "created") return false;
  const windowEnd = attempt.expiresAt ?? orderDueAt;
  if (!windowEnd) return true;
  return now.getTime() < windowEnd.getTime() + PAYMENT_GRACE_MS;
}
