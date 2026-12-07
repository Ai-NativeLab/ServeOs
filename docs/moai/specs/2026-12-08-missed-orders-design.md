# Missed orders — design (G5, issue #228)

**Status:** decided. **Date:** 2026-12-08. **Plan:** `docs/moai/plans/2026-12-08-missed-orders.md`.
**Base:** `feat/226-checkout-config` (checkout field registry, governorate areas).

Today a checkout that fails or is abandoned leaves no trace. This package keeps one
record per shopper per day of what they tried to buy, so the merchant can call them
back, turn it into an order, and see how much the recovery is worth.

## 1. The record

Module `src/server/missed-orders` (barrel `index.ts`), tenant table `missed_orders`
(FORCE RLS):

| Column | Meaning |
|---|---|
| `branch_id` | The checkout's branch (`ON DELETE SET NULL`). |
| `customer_name`, `phone`, `phone_key` | `phone` normalised (`normalizePhone`), `phone_key` from `phoneKey` so `010…` and `+2010…` are one shopper. **No row without a phone that passes the store's mobile rule.** |
| `cart` | jsonb lines: product, variant, quantity, options, dimensions, and the names and unit price the shopper saw. |
| `form_values` | jsonb: fulfilment, area id and name, address, notes, payment method, checkout-field answers (G4). |
| `reason` | `validation_failed` (the form refused the submit), `refused` (the server refused the order), `abandoned` (left after a valid phone). |
| `reason_detail` | The refusal code (`out_of_stock`, `minimum_order_not_met`, `area_not_deliverable`, `coupon_*`, `checkout_field_required`, …). |
| `source` | jsonb: locale, page path, referrer host, client session id. No IP, no user agent. |
| `status` | `open`, `converted`, `dismissed`, `followed_up`. |
| `capture_day` | The store-local date of the first capture. |
| `whatsapp_consent` | The shopper ticked the WhatsApp box at checkout (§5). |
| `converted_order_id` | The order it became (`ON DELETE SET NULL`). |
| `follow_up_due_at`, `followed_up_at`, `follow_up_skip_reason` | §5. |
| `restore_token_hash` | sha256 of the cart-restore link's token (§5). |

**One open record per store, phone and day:** a partial unique index on
`(tenant_id, phone_key, capture_day) WHERE status = 'open'`. A later capture the
same day updates that record (latest cart, values and reason) instead of adding one.

## 2. Capture (decided)

Every capture goes through `captureMissedOrder(tenantId, input)`. It refuses (returns
`skipped`) without a valid phone, and is rate-limited through the existing customer
rate ledger (`customer_rate_events`, new kind `missed_order_capture`): per client
address 30 per hour, per phone 20 per day, per store 2,000 per day. Over the limit
the capture is dropped silently — the checkout never fails because of it.

Where it is called:

1. **Server refusal** — `/api/orders`, when `placeOrder` throws a `DomainError`
   (out of stock, minimum not met, area not served, coupon refusal, branch closed,
   invalid schedule, …) or the field registry refuses: reason `refused` /
   `validation_failed`, detail = the code. Same request, after the refusal is decided,
   never blocking the 422.
2. **Form refusal** — when the checkout's own pre-checks stop a submit and the phone
   is valid: the form posts to `/api/missed-orders` with reason `validation_failed`.
3. **Abandonment** — once the phone is valid, the form posts a snapshot 20 seconds
   after the shopper stops typing (debounced) and on `pagehide` (`sendBeacon`), reason
   `abandoned`. At most one beacon per 20 s per page.

**A completed checkout is not a missed order.** Every capture carries the page's
client session id (a random id made when the checkout mounts); when the order is
placed, `/api/orders` deletes the open record with that session id. A record created
by an earlier, separate visit stays (the shopper did abandon then).

**Recovered** means converted from the dashboard, or placed through the restore link
(§5): the record becomes `converted` with the order id.

**Disclosure:** the checkout says, in both languages, under the phone field: "The
details you enter may be used to help you complete this order." (`checkout.missedNotice`).

## 3. Dashboard

`/dashboard/missed-orders`, permission **`customers:manage`** (owner, manager): this is
personal data of people who are not yet customers, gated like the customer directory.
Reached from the Orders page and the Home funnel card (the nav's role lists are pinned
by tests and stay as they are).

- List: newest first, 50 a page; search by name or phone (phone fragments as the
  customer directory does); filters: status, reason, date range. Each row: when,
  name, phone, items, cart value as captured, reason.
- **Convert**: a review page with the captured cart. The merchant can change
  quantities, remove lines, switch pickup/delivery, area and address, then confirm.
  Confirm calls `placeOrder` (channel `web`, staff as the audit actor): stock, prices,
  delivery fee and automatic offers are recomputed there, exactly as for a shopper.
  A captured coupon is not re-applied (the shopper's code is not stored). A refusal
  shows its message and nothing changes. On success the record becomes `converted`.
- **Dismiss**: `dismissed`.
- **Get cart link**: a restore link (§5) the merchant can send by hand today.
- Every merchant mutation is audited (`missed_order.converted`, `missed_order.dismissed`,
  `missed_order.restore_link_created`), as are the follow-up, a recovery through the
  link and the purge. **The anonymous capture is not** (decided): like a payment-receipt
  upload, a stranger's request must not be able to grow the store's hash-chained audit
  trail; it is rate-limited instead and allowlisted in `audit/coverage.ts` with that reason.

## 4. Funnel numbers

On the dashboard Home (owner/manager), last 30 days, web channel:

- attempts = organic web orders + missed orders captured in the period;
- **conversion without recovery** = organic web orders / attempts;
- **conversion with recovery** = (organic + recovered) / attempts;

where *recovered* = missed orders converted in the period and *organic* = web orders
not produced by a conversion. Computed in `missedOrderFunnel(tenantId, now)`.

## 5. WhatsApp follow-up — behind an interface, inactive on this base

Rules: only when the store has a connected WhatsApp number **and** the shopper ticked
"Message me on WhatsApp about this order" at checkout (shown only when the store has a
WhatsApp number linked), never to a number with an opt-out record, **one** message per
missed order, after the merchant's delay (default **30 minutes**, Settings → Checkout,
0–1,440), carrying a link that restores the cart.

This base has the WhatsApp ordering bot and the order-status queue, but **not**
WhatsApp connect (R3): no approved message templates (a first message to a shopper
outside the 24-hour window needs one) and no opt-out table. So:

- `FollowUpSender` interface (`src/server/missed-orders/follow-up.ts`) with
  `availability(tenantId, waId)` → `ready` | `not_connected` | `opted_out`, and `send`.
- The shipped sender is `notConnectedSender` (always `not_connected`). The drain
  `drainMissedOrderFollowUps(sender)` runs on the existing notifications worker tick:
  due records whose shopper consented are claimed, and with this sender each is
  marked `follow_up_skip_reason = 'whatsapp_not_connected'` — never sent, never retried.
- **It activates once WhatsApp connect merges:** R3 supplies a sender backed by its
  template and opt-out records; nothing else changes.
- The restore link `/checkout/restore?t=…` (on the store's host) works today: a random
  token (only its sha256 stored) valid 7 days and reusable until the record is converted;
  it refills the cart and the saved details, and the order placed from it marks the
  record `converted` on the order's own transaction.

The worker tick is daily on this base (Vercel Hobby); the delay is a minimum, not a
promise. Stated, not worked around.

## 6. Retention (decided)

Records that are not `converted` are **deleted 30 days after capture** with all their
personal data, by `purgeMissedOrders(now)` on the same daily tick (one audit summary
per store). Converted records are kept: they are the link between a recovery and its
order, and the funnel counts them.

## 7. Out of scope

- Email or SMS follow-up; more than one follow-up; follow-up templates per store.
- Capturing WhatsApp chat or POS baskets.
- Re-applying a shopper's coupon on conversion.
- A nav entry (role lists pinned by tests); funnel on the Analytics page.
