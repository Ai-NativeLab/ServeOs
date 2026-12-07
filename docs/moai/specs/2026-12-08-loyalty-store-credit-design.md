# Loyalty points and store credit — design (G13, issue #251)

**Status:** decided. **Date:** 2026-12-08. **Plan:** `docs/moai/plans/2026-12-08-loyalty-store-credit.md`.
**Builds on:** coupons and promotions (`2026-12-07-coupons-promotions-design.md`) — its stacking
order, its POS claim model and its "replay is never refused" rule are reused, not restated.

Today a refund can name `store_credit` as its method, but nothing is issued: the row is a label.
There are no points. This document fixes every rule a reviewer could otherwise ask about; where a
choice existed, one was made.

## 1. Decisions

| Question | Decision |
|---|---|
| Who owns a balance | **The handset.** One wallet per tenant per normalised phone (`phoneKey()`, the key migration 0059 groups guests by). See §2. |
| Points are earned on | What the customer paid **in money for the order, after every discount** (promotions, coupon, manual, trade), **VAT and service charge included, delivery fee excluded, credit and points used excluded**: `earnBase = total − deliveryFee − creditUsed − pointsValueUsed`. `points = floor(earnBase / earnPerAmount) × earnPoints`. |
| Why that base | It is the number the shopper sees and pays for the goods, whichever VAT mode the tenant prices in (a VAT-exclusive base would make "1 point per 10 EGP" mean different things in inclusive and exclusive tenants). Delivery is a pass-through cost. Paying with points or credit earns nothing — no earning on money the merchant already gave back. |
| When points become usable | **On completion, never on placement.** Web/WhatsApp: when the order moves to `completed`. POS: when the sale is recorded paid at the till (the goods leave the counter with the customer), including a replayed offline sale. |
| Points expiry | Each earning is a lot that expires `expiryMonths` after it was credited (merchant-set, **default 12**, 1–60). Spending consumes the **oldest-earned lots first** (FIFO by credit time). A **reversal** (a refund or cancel taking back the points an order earned) names the order's own lot (`source_entry_id`) and consumes **that lot first** — only what it cannot cover falls back to oldest-first — so returning a recent order never rescues an older lot from expiry. Expired remainders are written to the ledger as `expire` entries, lazily, under the wallet lock, before any balance is read for a spend and by a sweep. |
| Store credit expiry | **Never.** It is the customer's money (it comes from refunds and merchant goodwill). |
| Redemption in the stacking order | **After everything** — promotions, coupon, manual/trade order discount, service charge, VAT, delivery — i.e. on the final `total`. Points first (capped by the programme's minimum and maximum share), then store credit for what remains. Points go first because they expire and are capped; credit is cash-like and does not. |
| Tender or discount | **Both are tenders (payment methods), never discounts.** See §5. |
| Points rules | Merchant sets: earn `earnPoints` (default 1) per `earnPerAmount` (default 10.00); each point is worth `pointValue` (default 0.10, so 1% back); minimum redemption `minRedeemPoints` (default 100); maximum share of an order `maxRedeemPercent` (default 50%). |
| Refund-to-credit identity | The sale's phone. A walk-in till sale (no phone) needs the customer's phone entered on the refund (`creditPhone`); without one a `store_credit` refund is refused when the programme is on. |
| Negative balances | A spend never takes a balance below zero. A points **reversal** on a refund may (the customer spent points earned on the order they then returned); the deficit is netted against future earning. Store credit never goes negative. |
| Permission | New `loyalty:manage` (owner, manager): programme settings and goodwill adjustments. Reading balances and ledgers: `customers:manage`. |
| Default | **Both programmes off.** A tenant that never enables one sees no change: no rows, no fields, the `store_credit` refund method behaves exactly as before (recorded on the refund, no balance). |

## 2. Identity — one wallet per handset

`loyalty_wallets (tenant_id, phone_key)` is unique. A balance belongs to the phone number, the same
key every channel already produces:

- **Guests** (web guest checkout, WhatsApp, the till) earn into the wallet of the order's phone.
- **A registered account** reaches the wallet of its own phone **only once that phone is verified**
  (`customers.phone_verified_at` — proof of the handset; the column's own contract says a loyalty
  balance reads it and no other). A signed-in customer with a verified phone earns into that wallet
  whatever number they typed at checkout; an unverified account earns into the order's phone wallet
  and is told on the account page to verify the number to see and spend it.
- **Merging** therefore needs no step: a guest who later registers and verifies the number sees
  everything earned under it. Changing an account's phone clears its verification (existing rule),
  so it loses access to the old wallet until it verifies a number — the balance stays with the
  handset that earned it. Two accounts that verify the same handset see the same wallet.
- **Spending online** requires a signed-in account with a verified phone. A typed phone is never
  enough to spend.
- **Spending at the till** requires an online claim (§6) against a phone the customer states in
  person, and the customer's authorisation (§6a): a one-time code to the number's WhatsApp when the
  store has a sender, otherwise the cashier confirming the masked name within a per-sale cap.

## 3. The ledger

`loyalty_ledger` is **append-only**. A balance is always `Σ amount` over the wallet's entries of one
currency minus the uses tills are holding; there is no stored balance column to drift.

Enforced in the database (migrations 0063 and 0064): `loyalty_ledger` refuses `UPDATE`; it,
`loyalty_wallets` and `loyalty_claims` refuse a direct `DELETE` (row-level trigger) and any
`TRUNCATE` (statement-level trigger); `loyalty_wallets` also refuses `UPDATE` (re-pointing a
`phone_key` would hand a balance to another handset). `loyalty_claims` keeps its updates — redeem
and release are updates by design. Deleting a whole **tenant** still cascades through (the 0034
`pg_trigger_depth() = 0` pattern), so offboarding and demo resets work. The test harness switches
the `*_no_truncate` triggers off inside its own truncate transaction.

**Limit, and the recommendation.** The application's runtime role owns these tables, so it can
`ALTER TABLE … DISABLE TRIGGER` or drop them: the triggers stop mistakes and application bugs, not a
compromised app role or a hostile operator. The fix is infrastructure, not code: run migrations as
a separate owner role, and grant the runtime role only `SELECT, INSERT` on `loyalty_ledger` and
`loyalty_wallets` and `SELECT, INSERT, UPDATE` on `loyalty_claims` (the same applies to
`audit_events` and `stock_ledger`). Until then, the hash-chained audit log is the second record of
every balance change.

| `currency` | `entry_type` | sign | notes |
|---|---|---|---|
| credit | `issue` | + | refund-to-credit (`refund_id`) |
| credit | `adjust` | ± | goodwill, permission-gated, reason required, audited; a debit is capped at the balance |
| credit | `redeem` | − | spent on an order (`order_id`) |
| credit | `return` | + | a cancelled order or a refund gives back what it spent |
| points | `earn` | + | `expires_at` set; one per order (unique) |
| points | `reverse` | − | refund reversal, pro rata (§7) |
| points | `redeem` | − | `value_amount` = the money it paid |
| points | `return` | + | given back by a cancel/refund; expires one period after the original spend, so a cancel never extends a lot's life by more than that |
| points | `adjust` | ± | as credit; a credit adjustment gets a fresh expiry |
| points | `expire` | − | written lazily (§1) |

Amounts are numeric strings: credit in money (2 dp), points as whole numbers. Arithmetic is done in
integer piastres / whole points (`src/lib/loyalty.ts`, pure and client-safe so the till uses it
through `@shared/*`).

Idempotency is in the schema: one `earn` and one `redeem` per order per currency (partial unique
indexes), one entry per refund per currency per type.

## 4. Atomic spend

Every write to a wallet's ledger or holds first takes the **tenant's loyalty lock** — the
transaction-scoped advisory lock `pg_advisory_xact_lock(hashtext(tenant_id))`, the same lock every
audit event and order placement take — then (creating the wallet with `INSERT … ON CONFLICT DO
NOTHING` if needed) expires due lots, sums the ledger and the held claims, and appends. Two
checkouts racing for one balance therefore serialise on that lock; the second re-reads after the
first commits and is refused (`loyalty_balance_changed`, nothing written). Tests race two spends
with `Promise.all` against a real Postgres.

**Lock order, on every path** (as the code does it): **order row** (refunds and status transitions
lock it first, `SELECT … FOR UPDATE`) → **tenant loyalty lock** → **loyalty rows** (the hold being
redeemed, verified or lapsed is read `FOR UPDATE` under the tenant lock). Placement takes the
tenant lock before it inserts its (new) order row, which no other transaction can hold. The
stale-hold sweep and code verification take the tenant lock before touching a hold, so no path
takes a loyalty row and then waits on the tenant lock.

**No per-wallet row lock** (review #9): it was taken after the tenant lock on every path —
`lockWallet` / `lockWalletById` are the only ways to reach a wallet for writing and both take the
tenant lock first — so it could never be contended, and it was removed. Serialisation is
per tenant, which costs nothing at the volumes of one store.

## 5. Tender, not discount — and what ETA sees

ETA treats the two differently: a **discount** reduces the line's taxable base (ServeOS already
pushes every discount onto the lines, never `extraReceiptDiscountData`); a **payment method** is
one code on the document (`C`, `V`, …, `GC` Gift Card, `P` Points, `O`) and changes no amount.

- **Store credit is money already settled**: it was issued by a refund whose return receipt already
  reversed the original VAT, or given by the merchant. Spending it is paying, so it is a tender —
  `GC` (stored value) on the receipt. Charging VAT again on what it buys is correct.
- **Points are also a tender** — `P`, a code ETA publishes for exactly this. Treating them as a
  discount would lower the VAT base, re-split every line, and make refunds, refund VAT and the
  fiscal identities (`total = taxable + VAT + delivery`) depend on a balance the customer held; as
  a tender none of that moves. VAT is declared on the full price, which can over-declare and never
  under-declares. A merchant whose adviser wants points as a price reduction needs a follow-up
  (§12), not a different reading of these rows.
- The receipt carries one payment method: the largest tender wins (existing rule). POS tenders are
  `order_payments` rows with the new methods `store_credit` and `points`; web orders have no
  `order_payments` rows, so their loyalty tenders are read from the ledger and compared with the
  remainder paid by `orders.payment_method`.
- Return receipts are unchanged (`O`).

The order's figures (`subtotal`, `vat_amount`, `total`, line amounts) are identical with and
without a loyalty tender; only who paid changes. The amount still to collect on a web order is
`total − loyalty tenders`; an order fully covered is placed `paid`.

## 6. POS — online claim, offline never spends

Every till sale is replayed and a replay is never refused, so a balance can only be protected
**before** the sale (same reasoning as coupon claims).

- `GET /api/pos/v1/loyalty/lookup?phone=` — the wallet's spendable balances, the programme rules,
  how a spend will be authorised (`verification`: `otp` | `name` | `off`, §6a) and a **masked**
  display name — first name and the initial of the last ("Mona H."), from the registered account,
  else the latest order. Typing a number into a till never reveals who owns it. Read-only.
- `POST /api/pos/v1/loyalty/claim` `{phone, credit, points}` — under the wallet lock, checks the
  amounts against the balance less other held claims and the programme rules (minimum, maximum
  share of the ticket total sent), then **holds** them (`loyalty_claims`). A hold has no time
  limit: it counts against the balance until the sale redeems it or the till releases it, so an
  outage between claim and sync can never let the balance be spent twice.
- The sale carries `loyalty: {phone, claimId}` and tenders `store_credit` / `points` equal to the
  claim. Live (a till posting the sale directly): a loyalty tender without a matching claim is
  refused.
- **Replay is how every till sale arrives** (the outbox → `sync-ingest`, `replay=true`), and a
  replay is never refused. The wallet is debited **exactly what was tendered** — the receipt and
  the ledger always agree, so a refund's credit/points share (computed from the ledger) is what
  the customer actually spent. The hold decides only whether that debit was reserved. It is
  *covered* when a hold this device took on this wallet is unspent, unreleased, verified when it
  needed a code (§6a), at least as large as each tender, and the points are within the
  programme's maximum share of the **server's** total of the sale (not the till's ticket total).
  A covered sale is audited `loyalty.redeemed`. Anything else is still debited — to the hold's
  wallet, else the phone's, and the balance may go below zero — and audited
  `loyalty.tender_anomaly` with the figures (tendered, held, debited, the sale total and the
  points cap) and its causes (`no_wallet`, `no_claim`, `claim_released`, `claim_redeemed`,
  `claim_other_device`, `claim_unverified`, `over_hold`, `points_over_cap`). The owner gets one
  in-app alert per cause per store day; later sales with the same cause are in the audit log.
  A balance tender with neither a phone nor a hold debits nobody — the anomaly is the record.
- Points earned by a replayed sale are dated by the **server's receipt** of the sale, never the
  till's `occurredAt`, so a till clock cannot shorten or extend a lot's life.
- `POST /api/pos/v1/loyalty/claims/{id}/release` when the cashier removes it or clears the ticket.
  A hold the till never redeemed nor released (a crashed till) is released by the sweep after 24
  hours; a sale replaying a released claim is still recorded and debited (cause
  `claim_released`).
- **Offline** the till shows the last balances it looked up but cannot spend: the claim call is
  the gate. **Earning** works offline: the sale event carries the phone, and points are credited
  when the event replays.
- Applying a balance needs no extra permission (it is the customer's money); every claim, redeem
  and release is audited with the cashier.

### 6a. The customer authorises a till spend (review #3)

**Decision — a default for the owner to confirm.** A phone number is not proof that the person at
the counter owns the balance, so:

- **With a WhatsApp sender** (the platform's code channel is WhatsApp, `OTP_CHANNEL=whatsapp`, and
  the store has an active linked number — the same test as phone verification's
  `resolveOtpProvider`): the claim sends a six-digit code through the existing `OtpProvider`
  (`purpose: "till_spend"`, the message names the amount) to the wallet's number. The hold pays
  nothing until `POST /api/pos/v1/loyalty/claims/{id}/verify` accepts the code (ten minutes, five
  tries; the fifth wrong code releases the hold; a code that cannot be sent releases it at once;
  the daily sweep releases a hold whose code expired unentered). No per-sale cap applies. A live
  sale on an unverified hold is refused; a replayed one is debited and is an anomaly
  (`claim_unverified`).
- **Without one** (today, for every store, until Meta's authentication template is approved): the
  cashier must confirm the masked name with the customer (`nameConfirmed: true` on the claim, a
  checkbox at the till), and a claim may not exceed the merchant's **per-sale cap**
  (`tillSpendLimit`, default **100.00**). The `loyalty.claimed` audit event records the check
  (`name_confirmed`), the masked name shown and the cap.
- The merchant can switch spending at the till **off** (`tillSpendEnabled`, default on): the claim
  is refused; looking up and earning still work.
- Both settings are on the loyalty settings page (`loyalty:manage`). Audit events:
  `loyalty.claim_verified`, `loyalty.claim_code_wrong`, and `loyalty.claim_released` with reasons
  `otp_failed`, `otp_send_failed`, `code_expired`.

## 7. Cancellations and refunds

- **Cancel / reject** (web, WhatsApp, POS void) returns everything the order spent (`return`) and
  reverses everything it earned (POS earns at the sale), on the transition's transaction.
- **Web orders have no refund path in this base** (review #4, a known gap to record in the PR):
  `issueRefund`'s ceiling is the till's tenders (`order_payments`) and a web order has none, so it
  refuses every web refund, balance tenders included. Instead the dashboard order page offers
  **"Return credit and points to the customer"** (`loyalty:manage`, reason required) for a web or
  WhatsApp order that is completed (goods returned), cancelled or rejected and still has spent
  credit/points not given back: `return` entries for the remainder and a `reverse` of the points
  it earned, linked to the order (`order_id`), audited `loyalty.returned` with the reason; it
  cannot run twice. Cash the customer paid is refunded outside ServeOS until web refunds exist.
- **Refunds** (POS sales) are pro rata to the order total,
  computed cumulatively so rounding never drifts: after a refund, the order has returned
  `round(spent × refundedSoFar / total)` of each tender and reversed `round(earned × refundedSoFar /
  total)` points; a refund that leaves nothing refundable returns and reverses the rest. The money
  value of points given back is the **points returned × the rate they were spent at** (not a
  separately rounded share, which could value 3 points at 0.29); the refund that returns the last
  point returns exactly the value left. The
  loyalty share of a refund must go back to its source: the refund's payments must include
  `store_credit` and `points` rows of at least / exactly that share (the till and the dashboard
  prefill it; the server refuses a different split with `refund_loyalty_split`). Points cannot be
  refunded as cash.
- **Refund to credit**: every `store_credit` refund payment (the loyalty share and any money the
  merchant chooses to give back as credit) is issued to the wallet in the same transaction as the
  refund.

## 8. Storefront and account

- Account page: credit and points balances (and points value, next expiry) when the phone is
  verified; otherwise a line asking to verify the number (the verification panel already exists).
- Checkout (signed-in, verified phone, programme on, balance > 0): "Use my points" and "Use my
  credit" switches. The browser computes the plan with `src/lib/loyalty.ts`; the order POST sends
  `useCredit`, `usePoints` and the amounts shown; the server recomputes under the wallet lock and
  refuses `loyalty_balance_changed` if they differ. Every string in English and Arabic.

## 9. Reports

`/dashboard/loyalty`: outstanding store credit and points and the points' value at today's point
value (the liability) — the sum of each wallet's balance **above zero**, points net of lots already
past their date even when the sweep has not written their expiry yet; wallets **below zero** are
reported separately (count, credit and points owed) and never netted against the liability — and
per period: credit issued / redeemed / returned /
adjusted, points earned / redeemed / reversed / expired. Wallet list with balances, a wallet's
ledger, adjustments.

## 10. Dashboard

Programme settings and adjustments need `loyalty:manage` (owner, manager); every mutation emits an
audit event (`loyalty.settings_updated`, `loyalty.adjusted`, `loyalty.credit_issued`,
`loyalty.redeemed`, `loyalty.returned`, `loyalty.earned`, `loyalty.reversed`, `loyalty.expired`,
`loyalty.claimed`, `loyalty.claim_released`, `loyalty.tender_anomaly`).
The orders refund form prefills the loyalty share and asks for the customer's phone when a walk-in
sale is refunded to credit.

## 11. Existing behaviour

With both programmes off: no wallet, ledger or claim row is written; checkout, the till, refunds and
fiscal documents are byte-identical; existing ordering, POS, refund and fiscal tests pass unchanged.

## 12. Decided during the build

- **Lock order is order row → tenant lock → loyalty rows** (§4). Every audit event takes the
  tenant advisory lock (`recordAuditEvent`), so the loyalty paths take it before any loyalty row; a
  path that locked a loyalty row and then audited would otherwise deadlock against a placement
  holding the advisory lock.
- **Points held by a till count as spent** in the FIFO walk, so a hold protects its lots from
  expiring under it.
- **A balance tender at the till without a claim** is refused live as an unknown tender method;
  `addTender` never accepts one.
- **The refund forms prefill the split the server requires** (review #10). A full refund starts
  with the balance shares first and the rest in cash; a partial refund's payments follow the lines
  chosen, split with `refundTenderSplit` — the server's own `refundLoyaltyShare` — from the sale's
  `loyalty` basis, which `getSale` (dashboard and `GET /api/pos/v1/sales/{id}`) carries only for a
  sale that spent a balance. The cashier no longer learns the split from a refusal.
- **The dashboard order page** shows the credit and points an order was paid with and, for a web
  order, the amount still to collect.
- **Navigation**: `/dashboard/loyalty` is reached from the Customers page (the nav lists are
  pinned by existing tests, as for Promotions).
- **The daily worker tick** also writes due expiries and releases till holds older than 24 hours.
  The expiry sweep covers **every** lot past its date that has no `expire` entry yet (no recent
  window), in batches of 200 wallets per transaction, starting no new batch after 20 s; what is left
  is reported (`complete: false`) and finished by the next run, as settled wallets drop out.

## 13. Out of scope

Points as a price reduction (discount) for
VAT; earning or spending in the WhatsApp chat (WhatsApp orders do earn on completion); refunds of
web orders (no refund path exists — balances go back through the order page's return, §7);
expiring store credit; tiers, birthday bonuses, referral points;
points on delivery fees; transferring balances between phones; a customer-facing ledger history
(the account shows balances and next expiry only); purging released claims.
