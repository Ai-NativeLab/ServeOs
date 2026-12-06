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
} as const;

export type OrderLimitedField = keyof typeof ORDER_FIELD_LIMITS;
