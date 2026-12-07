# Order protection — design (G6, issue #236)

**Status:** decided; revised after the security review (§11). **Date:** 2026-12-08. **Plan:** `docs/moai/plans/2026-12-08-order-protection.md`.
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
phone and store limits). **They are never followed up on WhatsApp** (review fix): the drain
skips them and the sender's permit is refused (`protection_refusal`); a later page snapshot
from the same session never relabels one; and a request refused as a bot never records
WhatsApp consent.

## 3. Blocklist (decided)

- **Block** from the dashboard order page ("Block this number", with an optional note)
  and from the blocklist screen (type a number). **Unblock** from both. Permission
  `customers:manage` (owner, manager), like the missed-orders list: it is a decision
  about a person. Staff see the "Blocked" badge but not the buttons.
- A blocked phone's shopper order is not placed. The shopper sees a neutral message —
  **"We could not place this order. Please contact the store."** (code
  `order_not_accepted`, both languages) — never a fake success and never the word
  "blocked". The attempt is captured as a missed order with reason `blocked_phone`.
- Checked inside `placeOrder`'s transaction **after** the cart, prices, stock, area and
  minimum are validated (review fix): a junk order gets the same validation error whether or
  not its number is blocked, so the refusal never reveals which numbers a store blocks.
- A number written with its own country code ("+…"/"00…") is judged by that country, so a
  WhatsApp-verified foreign number can be blocked from the order page (review fix).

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
  **Its own message by design** (decided after review): unlike a block, the limit is a
  published store rule the shopper can act on (order tomorrow, or call the store), and it
  only confirms what the shopper already knows — that this number ordered today.
- Served by `orders_tenant_phone_placed` on (tenant, stored number, placed time): the query
  matches the key's few stored spellings (`phoneKeySpellings`) with text equality and keeps
  `customer_phone_key() = key` as the exact check. An expression index on
  `customer_phone_key()` cannot serve it: under FORCE row-level security a condition calling
  a non-LEAKPROOF function never becomes an index condition, and marking it LEAKPROOF needs
  a superuser.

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
     phone → **once the whole order has passed every other check** (cart, prices, stock,
     area, minimum, blocklist, daily limit; review fix) a code is sent and the answer is
     422 `phone_confirmation_required` (`sentTo` masked). Not captured. A send that fails
     deletes its code, so the next submit sends one.
  2. The checkout shows a code box; the shopper's re-submit carries `phoneCode`. A wrong
     code answers `phone_code_invalid`; on the fifth wrong code, or an expired code,
     `phone_code_locked` and the attempt is captured as `phone_unconfirmed`. "Send a new
     code" re-submits with `resendPhoneCode: true`.
  3. A confirmed code stays good for that checkout session and phone for **30 minutes**,
     so a later refusal (out of stock) does not cost another code.
- **Limits** (rate ledger; review fixes): one code per minute per session; **3 per
  checkout token and 5 per checkout session**; per phone 5 an hour and 10 a day, counting
  only a session's FIRST code to the number (its resends are bounded by the token and
  session caps instead, so they cannot use the number up); one client address may start at
  most 2 of a number's sessions an hour (so one client cannot lock a shopper out); 10 first
  codes an hour per address; per store 500 an hour — past which only a first code from an
  address with no code this hour is sent, so a flood cannot crowd out shoppers still waiting
  for theirs. Over a limit: `phone_code_rate_limited`.
- The anonymous code issue writes no audit event (like the missed-order capture: a
  stranger's request must not grow the audit chain); allowlisted with that reason.

## 6. Bot and abuse checks (decided)

Off by default (`botCheck`). When on, `/api/orders` refuses a submission when:

1. it carries no valid checkout token (the G5 token, signed per store and session, and
   bound to this browser's checkout cookie) — only when this deployment can sign tokens at
   all: the same neutral `order_not_accepted` as a block; not captured (no session); or
2. the hidden field (JSON `trap`, input `sv_hp_ref` — a name no autofill or password
   manager fills; off-screen, `tabindex=-1`, `autocomplete=off`, inside an `aria-hidden`
   wrapper) is filled; or
3. it arrives sooner than `minSecondsOnPage` (default 4) after the session's checkout page
   was served (the token's own signed start time — no client clock).

For 2 and 3 a real shopper can trip the check, so (review fix) the order is not lost: the
answer is `order_retry_later` ("Please wait a moment, then place your order again."), the
checkout keeps everything typed (and clears the hidden field), and the attempt is captured
as `bot_suspected` without WhatsApp consent.

**The checkout token** (review fix): bound to a first-party, HttpOnly `serveos_checkout`
cookie the proxy sets with the checkout page (the token carries a hash of it; any other
cookie, or none, makes it invalid — a token replayed from another client carries no
session); lives **2 hours**, renewed silently every 25 minutes and when the page becomes
visible (`POST /api/checkout-session`: same session and start time, a new token id; a token
younger than 20 minutes is handed back unchanged; a session lives at most 12 hours); each
token id is good for **8 order submissions** while the bot check or the phone code is on
(`checkout_session_expired` past that: the checkout starts a new session, keeps the input
and asks the shopper to try again in a moment). With every protection off the token is
never counted.

The settings page says when the bot check runs **without a checkout token secret**
(no `CHECKOUT_TOKEN_SECRET`/`SUPABASE_JWT_SECRET`): in production nothing is signed and only
the hidden field runs; in development the key is in the source.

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
- **refused** = the **shopper's** refusal only (review fix): cancelled after the order had
  been confirmed with the reason `customer_refused` (the order page's "Customer refused"
  button). Courier returns are not on this base: they arrive with the courier package (S6)
  through the `courierReturnedSql` hook and will count as refused then;
- **cancelled** = everything else that did not complete: cancelled while still pending (by
  the shopper or the store), and the store's own rejections and cancellations — they say
  nothing about the shopper;
- band, from decided orders (completed + refused):
  - **new** — no decided order yet;
  - **good** — ≥ 80 % completed;
  - **mixed** — 50 %–79 %;
  - **poor** — < 50 %;
- shown as "Completed 9 of 10 past orders" with the band and the counts behind it, and
  whether the number is blocked.

Computed live from `orders` (`customerHistory`), matched by `customer_phone_key()`, the
SQL twin of `phoneKey()` that already backs the customer directory, reached through the
number's stored spellings (`orders_tenant_phone_placed` / `orders_customer_phone`); the
refusal check uses `order_status_events_order`.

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
- Shopper-facing strings in `src/lib/i18n/{en,ar}.ts`: `apiError.order_not_accepted`, `apiError.order_retry_later`, `checkout.tryAgainMoment`,
  `apiError.phone_order_limit`, the phone-code box and its errors.

## 10. Out of scope

- The shared delivery score (§8) until the legal review.
- Country and anonymiser (VPN/proxy) blocking from the issue's list — **deferred**: no
  IP-intelligence source on this base and the checkout does not store addresses; later
  package.
- A third-party captcha (§6).
- Blocking by email, address or device; automatic blocking from the history band.
- Courier returns in "refused" (S6).
- Phone codes by email or SMS (T8: no SMS).
- Recording WhatsApp refusals as missed orders.

## 11. Security review fixes (2026-12-08)

1. Refused attempts (`blocked_phone`, `phone_limit`, `phone_unconfirmed`, `bot_suspected`)
   are never followed up; a bot never records consent (§2).
2. Phone codes: sent only after full validation; 3 per token, 5 per session; a number's
   allowance counts distinct sessions; 2 sessions per number per address an hour; first
   codes beat repeats past the store allowance; a failed send leaves no code (§5).
3. Checkout token bound to a first-party cookie, 2-hour life with silent refresh, 8
   submissions per token (§6).
4. Indexes `orders_tenant_phone_placed` and `order_status_events_order` (migration 0071).
   **Deploy note:** this base's runner applies each migration in one transaction, so
   `CREATE INDEX CONCURRENTLY` is not possible; the plain build blocks writes to `orders`
   and `order_status_events` while it runs. Apply in a quiet window, or pre-build both
   indexes by hand with `CREATE INDEX CONCURRENTLY IF NOT EXISTS` under the same names (the
   migration's statements are `IF NOT EXISTS`). `orders_customer_phone` is now a prefix of
   the new index and can be dropped later.
5. Cart validation runs before the blocklist (§3).
6. Hidden field renamed; the time floor and hidden field ask the shopper to retry instead
   of refusing (§6).
7. Settings page warns when the bot check has no token secret (§6).
8. Foreign WhatsApp numbers can be blocked (§3).
9. History counts only the shopper's refusal (§7).
10. The daily-limit refusal keeps its own message by design (§4); country and anonymiser
    blocking stay deferred (§10).

