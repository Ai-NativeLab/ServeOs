# Order protection — design (G6, issue #236)

**Status:** decided. **Date:** 2026-12-08. **Plan:** `docs/moai/plans/2026-12-08-order-protection.md`.
**Base:** `feat/228-missed-orders` (Arabic/English storefront, customer accounts with
normalised phone keys and the rate ledger, coupons, checkout configuration, missed-order
capture with the signed checkout token and the platform rate ledger).

Cash-on-delivery merchants lose money on fake and refused orders. This package gives a
store five single-tenant tools: block a number, cap orders per number per day, ask for a
phone code before accepting an order, refuse obviously automated submissions, and see a
shopper's history at this store beside each order. **Every tool is off by default; with
all of them off, checkout behaves exactly as before.** The shared delivery score across
stores is designed here (§8) but not built: it waits on a legal review.

## 1. Where the rules apply (decided)

| Channel / actor | Blocklist | Per-phone limit | Phone code | Bot check |
|---|---|---|---|---|
| Storefront (`/api/orders`, shopper) | yes | yes | yes | yes |
| WhatsApp bot (shopper) | yes | yes | no — the number is Meta-verified | no |
| POS sale or replay | **never** | **never** | never | never |
| Dashboard conversion of a missed order (staff) | no | no | no | no |

The blocklist and the limit live in `placeOrder` (one place for both shopper channels);
they apply when `channel` is `web` or `whatsapp`, the order is not a replay, and the
audit actor is the shopper (`actorType` absent or `customer`, no cashier). A merchant's
own action (staff conversion, actor `user`) is never refused by the merchant's own
protection rules. The phone code and the bot check are storefront-only and live in the
route, before `placeOrder`.

A WhatsApp refusal behaves like every other WhatsApp refusal on this base (out of stock,
closed branch): the turn rolls back. It is not recorded as a missed order — capture is a
storefront feature (G5 §7).

## 2. Module and data

Module `src/server/risk` (barrel `index.ts`).

### `blocked_phones` (tenant, FORCE RLS)

| Column | Meaning |
|---|---|
| `phone_key` | `phoneKey()` of the number — `010…`, `+2010…` and Arabic-Indic digits are one number. Unique per tenant. |
| `phone` | The normalised number, for display. |
| `note` | Optional merchant note, ≤ 200 characters. |
| `blocked_by_user_id` | Who blocked it (`ON DELETE SET NULL`). |
| `created_at` | When. |

Unblock deletes the row. Both are audited (`risk.phone_blocked`, `risk.phone_unblocked`);
the audit metadata holds the row id and the last four digits only, never the full number.

### `checkout_phone_codes` (tenant, FORCE RLS)

One row per code sent to a shopper at checkout: `session_id` (from the checkout token),
`phone_key`, `code_hash` (salted scrypt, `hashOtpCode`), `attempts`, `expires_at`
(10 minutes, `OTP_TTL_MS`), `confirmed_at`, `created_at`. Rows older than one day are
deleted by `purgeCheckoutPhoneCodes` on the existing daily worker tick.

### Settings

`tenant_settings.data.orderProtection` (no migration), read through
`getOrderProtection(tenantId)` with these defaults:

| Key | Default | Range |
|---|---|---|
| `maxOrdersPerPhonePerDay` | `null` (off) | 1–20 |
| `phoneConfirmation` | `false` | — |
| `botCheck` | `false` | — |
| `minSecondsOnPage` | `4` | 2–120 (used only when `botCheck` is on) |

Saved by `setOrderProtection` (validated, audited `settings.order_protection_changed`
with before/after).

### Missed-order reasons

`missed_order_reason` gains `blocked_phone`, `phone_limit`, `phone_unconfirmed` and
`bot_suspected` (`ALTER TYPE … ADD VALUE`: a catalogue change, no rewrite). These
captures are kept even when the phone already ordered that day (a limit refusal means it
did); every other capture rule from G5 holds (valid phone, valid checkout token, address,
phone and store limits).

## 3. Blocklist (decided)

- **Block** from the dashboard order page ("Block this number", with an optional note)
  and from the blocklist screen (type a number). **Unblock** from both. Permission
  `customers:manage` (owner, manager), like the missed-orders list: it is a decision
  about a person. Staff see the "Blocked" badge but not the buttons.
- A blocked phone's shopper order is not placed. The shopper sees a neutral message —
  **"We could not place this order. Please contact the store."** (code
  `order_not_accepted`, both languages) — never a fake success and never the word
  "blocked". The attempt is captured as a missed order with reason `blocked_phone`.
- Checked inside `placeOrder`'s transaction before any stock or totals work.

## 4. Per-phone daily limit (decided)

- Merchant sets a maximum (1–20) of **open orders per phone per store-local day**;
  default off. "Open" means placed that day and not `cancelled` or `rejected`; a
  completed order still counts toward the day.
- Enforced **atomically** in `placeOrder`: the count runs after the per-tenant advisory
  lock that already serialises order numbering, so two concurrent orders from one
  number cannot both pass. Counted over web, WhatsApp and staff-converted orders with
  the same phone key; POS walk-in sales are never counted (sentinel phone) and never
  refused.
- Refusal: code `phone_order_limit`, "You have reached this store's daily order limit
  for this number. Please contact the store." Captured with reason `phone_limit`.

## 5. Phone confirmation (decided)

- Off by default. When on **and effective**, `/api/orders` places a shopper's order only
  after the shopper confirms a 6-digit code sent to the order's phone.
- **Delivery: WhatsApp only.** The code goes through the existing `OtpProvider` seam as a
  `WhatsAppOtpProvider` from the store's active linked WhatsApp sender, when
  `OTP_CHANNEL=whatsapp`. **It never falls back to email**: an emailed code proves an
  inbox, not the handset.
- **Effective** = switched on, a WhatsApp sender is ready, and checkout tokens can be
  issued. On this base the WhatsApp sender **waits on WhatsApp connect (R3)**: a
  first message to a shopper outside the 24-hour window needs an approved
  authentication template that does not exist yet. Until then the settings page says
  so, the switch is saved but not effective, and orders are accepted without a code
  (fail-open, stated on the page — refusing every order would be worse).
- Flow, one endpoint:
  1. The order POST arrives without a confirmed code for this checkout session and
     phone → a code is sent and the answer is 422 `phone_confirmation_required`
     (`sentTo` masked). Not captured.
  2. The checkout shows a code box; the shopper's re-submit carries `phoneCode`. A wrong
     code answers `phone_code_invalid`; on the fifth wrong code, or an expired code,
     `phone_code_locked` and the attempt is captured as `phone_unconfirmed`. "Send a new
     code" re-submits with `resendPhoneCode: true`.
  3. A confirmed code stays good for that checkout session and phone for **30 minutes**,
     so a later refusal (out of stock) does not cost another code.
- **Limits** (rate ledger kind `checkout_phone_code`): one code per minute per session;
  per phone 5 an hour and 10 a day; per client address 10 an hour; per store 500 an
  hour. Over a limit: `phone_code_rate_limited`.
- The anonymous code issue writes no audit event (like the missed-order capture: a
  stranger's request must not grow the audit chain); allowlisted with that reason.

## 6. Bot and abuse checks (decided)

Off by default (`botCheck`). When on, `/api/orders` refuses a submission when:

1. the hidden honeypot field (`website`, off-screen, `tabindex=-1`, `autocomplete=off`)
   is filled; or
2. it carries no valid checkout token (the G5 token, signed per store and session) —
   only when this deployment can sign tokens at all; or
3. it arrives sooner than `minSecondsOnPage` (default 4) after the token was issued
   (the token's own issue time — no new client clock).

Refusal is the same neutral `order_not_accepted` as a block (a bot learns nothing),
captured as `bot_suspected` when the token is valid; a submission without a valid
token cannot be captured (no session to bind it to) and is only logged — storing it
would let a stranger grow the store's tables.

**No third-party captcha in this package.** A captcha sends shopper data to a third
party (consent under Egypt's PDPL), adds friction for cash-on-delivery shoppers on
low-end phones, and needs per-environment keys. The token, honeypot, time floor, the
existing capture limits and the per-phone limit cover obviously automated traffic;
the phone code covers the rest. A Turnstile check can later sit behind the same
`botCheck` seam.

## 7. Customer history beside each order (decided)

On the dashboard order page, for the order's phone at **this store only**:

- counts: **placed** (past orders, this one excluded), **completed**, **refused**,
  **cancelled**, **open**;
- **refused** = `rejected` by the store, or `cancelled` after the order had been
  confirmed (a status event left `pending` before the cancel). Courier returns are not
  on this base: they arrive with the courier package (S6) and will count as refused then;
- **cancelled** = cancelled while still pending (by the shopper or the store);
- band, from decided orders (completed + refused):
  - **new** — no decided order yet;
  - **good** — ≥ 80 % completed;
  - **mixed** — 50 %–79 %;
  - **poor** — < 50 %;
- shown as "Completed 9 of 10 past orders" with the band and the counts behind it, and
  whether the number is blocked.

Computed live from `orders` (`customerHistory`), matched by `customer_phone_key()`, the
SQL twin of `phoneKey()` that already backs the customer directory.

## 8. Shared delivery score — future item, NOT built

The programme spec (§6.5, decision T4) requires a legal review against Egypt's Personal
Data Protection Law first. Design for when it is cleared:

- **Storage:** platform-level table `delivery_score_outcomes` with no tenant column:
  `phone_hash` = HMAC-SHA256(platform salt, `phoneKey`), outcome counts (delivered,
  refused, cancelled) and `updated_at`; per-contributor bookkeeping keyed by an opaque
  contributor id so a store can withdraw its contribution.
- **Opt-in, both ways:** a store contributes only after opting in, and reads only after
  opting in (no reading without contributing).
- **What a store sees:** an aggregate band and an order count for the number — never
  another store's name, orders, dates or amounts; no band under a minimum count.
- **Storefront notice** (both languages) before contributing: delivery history is used to
  prevent failed deliveries.
- **Ready in this package without collecting anything cross-tenant:** the per-tenant
  history already keys by `phoneKey` (what the hash will be taken over) and classifies
  each order with `classifyOrderOutcome` → `delivered | refused | cancelled | open`, the
  §6.5 vocabulary (`src/server/risk/history.ts`). A future contribution job reads exactly
  that, per store, after opt-in. This package adds **no** platform-level table, no hash
  of any phone, no opt-in flag and no storefront notice: all four arrive with the score
  itself, after the legal review. `customerHistory` reads only the viewing store's
  orders under its own RLS scope (tested: another store's order with the same number is
  not counted).
- **Build order once cleared:** (1) the storefront privacy notice in both languages and
  the merchant opt-in settings; (2) the platform table and salt (an environment secret,
  rotated by re-hashing); (3) a contribution job per opted-in store, incremental by
  order `updated_at`, writing only counts; (4) the read path on the order page, beside
  the per-store history, showing the band and count only above a minimum count;
  (5) withdrawal: an opted-out store's contribution is subtracted and its reading stops.
- **Open legal questions for the review:** lawful basis for processing (legitimate
  interest vs consent) under the PDPL; whether a salted hash of a phone number is still
  personal data (assume yes); retention period; data-subject access and erasure for a
  number's aggregate; cross-border hosting of the platform table.

## 9. Dashboard (English) and storefront strings

- **Settings → Order protection** (`/dashboard/settings/protection`, `customers:manage`):
  daily limit, phone confirmation (with its effective state and why), bot check and
  minimum seconds; the **blocked numbers** list with add and unblock. Every save goes
  through the service and is audited.
- Order page: history card, "Blocked" badge, Block / Unblock.
- Missed orders list: labels for the four new reasons.
- Shopper-facing strings in `src/lib/i18n/{en,ar}.ts`: `apiError.order_not_accepted`,
  `apiError.phone_order_limit`, the phone-code box and its errors.

## 10. Out of scope

- The shared delivery score (§8) until the legal review.
- Country and anonymiser (VPN/proxy) blocking from the issue's list: no IP-intelligence
  source on this base and the checkout does not store addresses; later package.
- A third-party captcha (§6).
- Blocking by email, address or device; automatic blocking from the history band.
- Courier returns in "refused" (S6).
- Phone codes by email or SMS (T8: no SMS).
- Recording WhatsApp refusals as missed orders.
