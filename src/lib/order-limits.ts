/**
 * The maximum length of every free-text field an order carries (#177).
 *
 * `/api/orders` is public and unauthenticated and writes a row per call, yet
 * nothing bounded what it stored: a 20,000-character name went into the row,
 * the dashboard order list, the kitchen ticket and the printed receipt.
 *
 * ENFORCED in `placeOrder` (`@/server/ordering/field-limits`), the one function
 * the storefront, the POS and the WhatsApp runner all place orders through — so
 * the three channels cannot disagree. Over the maximum is a refusal
 * (`field_too_long`, a 422 on `/api/orders`), never a truncation: silently
 * storing less than was sent is its own bug.
 *
 * ONE EXCEPTION, and it is the opposite rule on purpose: a sale REPLAYED from
 * an offline till is never refused for length. It already happened — the
 * customer paid and left — and a refused event halts every sale queued behind
 * it. There the over-long text is cut with `truncateText` and the cut is
 * recorded in the audit trail (`truncatedAtReplay` on `sale.recorded`).
 *
 * Measured the way `@/app/subscribe/enquiry-input` measures its own
 * `FIELD_LIMITS`: `String.length` of the TRIMMED value, i.e. of what is stored.
 * `customerName` and `customerPhone` deliberately equal that module's `name`
 * and `phone` ceilings (120 is also what the WhatsApp reducer already cut a
 * typed name to).
 *
 * The columns themselves are Postgres `text`, which has no width, so the
 * database can never be the thing that refuses: these are the only bounds.
 * They are not mirrored as `varchar(n)` on purpose — rows written before the
 * bound existed may exceed it, and narrowing the column would fail the
 * migration on exactly the data this guards against.
 *
 * `customerEmail` is listed for completeness: its 254 ceiling predates this
 * (`isEmailShaped` in the ordering service) and applies where the address is
 * stored at all, i.e. to EG tenants.
 *
 * Client-safe (no server imports): the checkout form reads it for `maxLength`.
 */
export const ORDER_FIELD_LIMITS = {
  customerName: 120,
  customerPhone: 40,
  customerEmail: 254,
  notes: 500,
  addressText: 500,
  paymentReference: 120,
  paymentProofUrl: 2048,
  /** A reason code in practice (`staff_meal`, `promo`…), but stored as free text. */
  orderDiscountReason: 120,
} as const;

/**
 * The same, for the free text a single LINE carries. Kept apart from
 * `ORDER_FIELD_LIMITS` because these are fields of `lines[i]`, not of the
 * order: `lineNote` bounds `lines[i].note`, `lineDiscountReason` bounds
 * `lines[i].discountReason`.
 */
export const ORDER_LINE_FIELD_LIMITS = {
  lineNote: 200,
  lineDiscountReason: 120,
} as const;

/**
 * How many entries the two lists a request can grow may hold: the lines of an
 * order, and the modifier option ids on one line. Far above any real basket —
 * the point is that "a request" has a ceiling, not to shape a menu. Over the
 * maximum is refused (`too_many_lines` / `too_many_options`).
 */
export const ORDER_LIST_LIMITS = {
  lines: 200,
  selectedOptionIds: 50,
} as const;

export type OrderLimitedField = keyof typeof ORDER_FIELD_LIMITS | keyof typeof ORDER_LINE_FIELD_LIMITS;
export type OrderLimitedList = keyof typeof ORDER_LIST_LIMITS;

/**
 * Cuts `value` to at most `max` UTF-16 units — the unit every limit here is
 * measured in — WITHOUT splitting a character. `String.slice` alone would cut
 * an emoji (two units) in half and leave an unpaired surrogate, which Postgres
 * stores as U+FFFD and the WhatsApp API refuses. When the limit lands inside a
 * pair, the whole character is dropped, so the result may be one unit short.
 *
 * Used only where an over-long value is cut instead of refused: a sale
 * replayed from an offline till (which may never be refused for length) and
 * the WhatsApp reducer (which cuts a name before the customer confirms it).
 */
export function truncateText(value: string, max: number): string {
  if (value.length <= max) return value;
  const last = value.charCodeAt(max - 1);
  const endsInsidePair = last >= 0xd800 && last <= 0xdbff;
  return value.slice(0, endsInsidePair ? max - 1 : max);
}
