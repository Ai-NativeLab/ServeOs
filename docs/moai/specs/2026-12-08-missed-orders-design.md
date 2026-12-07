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
| `session_id`, `consent_session_id`, `customer_id` | The checkout session (from the signed checkout token), the session whose own tick gave consent, and a signed-in shopper (from their cookie). §8. |
| — | Cart links live in `missed_order_restore_links` (one row per link, sha256 of the token). §8. |

**One open record per store, phone, day and checkout session** (review fix, §8): a
partial unique index on `(tenant_id, phone_key, capture_day, session_id) WHERE status
= 'open'`. A later capture from the same session updates that record (latest cart,
values and reason); a capture from another session never touches it.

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

**A completed checkout is not a missed order.** When the order is placed,
`/api/orders` deletes every open record of that store for the order's phone on that
store-local day (any session) and this checkout session's own records; a capture for
a phone that already ordered that day is skipped (review fix, §8).

**Recovered** means converted from the dashboard, or placed through the restore link
(§5): the record becomes `converted` with the order id.

**Disclosure:** the checkout says, in both languages, directly under the phone field
and before anything is typed: "Details you enter here may be kept for up to 30 days
even if you don't place the order, and the store may contact you about it."
(`checkout.missedNotice`; review fix, §8).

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
  a new link does not invalidate an earlier one. It opens the checkout with the cart and
  details rendered by the server (nothing written to that browser's storage), and the
  order placed from it marks the record `converted` on the order's own transaction.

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

## 8. Review fixes (2026-12-07) — defaults for the owner to confirm

The first review found that a stranger could fill a store's list, overwrite a
shopper's record, and leave shoppers who did order listed as missed. What changed,
and the defaults chosen (each marked **default — confirm**):

### Capture is bound to the store's own checkout page

- **Checkout token.** Each server-rendered checkout page carries a short-lived
  signed token (`src/server/missed-orders/checkout-token.ts`): HMAC-SHA256 over
  store id, a server-made session id and the issue time; valid **12 hours**
  (**default — confirm**). Every capture (`/api/missed-orders` and the refusal
  capture inside `/api/orders`) requires it; the session id comes from the token,
  never from the body. Key: `CHECKOUT_TOKEN_SECRET`, else derived from
  `SUPABASE_JWT_SECRET`; in production with neither, nothing is captured
  (**owner action: set `CHECKOUT_TOKEN_SECRET` in Vercel**).
- `/api/missed-orders` requires a same-site `Origin`, takes the store from the
  host (`x-tenant-slug` from the proxy, never the body) and reads at most
  **16 KB** of body (**default — confirm**).
- **Cart from the catalogue.** Only product id, variant id, quantity and option
  ids are read; names and the unit price are the catalogue's (published product,
  live variant, option deltas). Unknown ids are dropped; at most **30 lines** and
  **20 option ids** per line (**default — confirm**).
- **Limits.** Per client address **30 an hour in one store and 60 an hour across
  all stores** (a platform ledger, `platform_rate_events`, hashes only); per phone
  20 a day; per store 2,000 a day — and past the store cap, an address that has
  not captured in that store today is still accepted, so a flood from a few
  addresses cannot crowd out real shoppers (**defaults — confirm**).

### One record per checkout session

- The open-record key is now store + phone + day + **checkout session**. A capture
  from another session never touches an existing record; it gets its own (still
  limited per phone and per address).
- WhatsApp consent is recorded only from that session's own tick
  (`consent_session_id` = the session that entered the phone), never merged in.
- `FollowUpSender.send` takes a `FollowUpPermit` only `grantFollowUpPermit` can
  issue, and it issues one only when: consent was given in the session that
  entered the phone, the sender reports no opt-out, and the number has had **no
  follow-up from any store in the last 24 hours** (platform-wide ledger, recorded
  before the send).

### Shoppers who ordered are not missed

- Placing an order deletes every open record of that store for the order's
  normalised phone on that store-local day (any session), on the order's own
  transaction (in a savepoint: a failure never costs the order).
- A capture for a phone that already has an order in that store that day is
  skipped; both sides take the same per-store, per-phone lock, so a capture racing
  the placement either lands first (and is deleted) or sees the order (and is
  skipped).
- The checkout stops its 20-second timer and its page-leave beacon the moment
  submit starts.

### Field rules at capture and conversion

Captured answers go through `sanitizeCapturedAnswers` (`src/lib/checkout-fields.ts`)
against the store's **current** registry, at capture and again at conversion:
switched-off fields, duplicates and over-length or malformed values are dropped,
labels are the current ones, notes are kept only while the notes field is on.

### Privacy (**defaults — confirm**)

- **Notice** under the phone field, shown before the shopper types: "Details you
  enter may be kept for up to 30 days even if you don't place the order, and the
  store may contact you about it." (Arabic beside it.)
- **After conversion** the record keeps only its status, the order link, dates,
  branch and reason; name, phone, cart, form values and source are deleted. The
  funnel only needs status and dates.
- **Sensitive reads.** Opening the list writes `missed_order.list_viewed` (page,
  rows shown, whether a search ran — never the search text); opening a record
  writes `missed_order.viewed`, as the customer directory does.

### Conversion and the cart link

- Conversion keeps the shopper's payment method when it is still enabled and
  (for a transfer) a reference was captured, else cash; and the signed-in
  customer (resolved from the shopper's session cookie at capture, never the body)
  when that account is still active.
- Cart links live in `missed_order_restore_links`: a new link no longer replaces
  an earlier one; each stays valid until it expires (7 days) or the record is
  converted.
- Opening a link renders the checkout prefilled from the server; nothing is
  written to that browser's storage (not the cart, not the details), and an order
  placed from it does not save the details on that device.
