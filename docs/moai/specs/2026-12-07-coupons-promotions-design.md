# Coupons and promotions — design (G3, issue #225)

**Status:** decided. **Date:** 2026-12-07. **Plan:** `docs/moai/plans/2026-12-07-coupons-promotions.md`.

Today the only discounts are manual POS line and order discounts (manager-authorised,
`pos_adjustment_events`) and the timber trade-account percentage (folded into
`orders.discount_amount`). Online stores need codes and automatic offers. This
document fixes every rule a reviewer could otherwise ask about. Where a choice
existed, one was made; the alternatives are listed under "Out of scope" only when
they are real follow-ups.

## 1. The model

One table, `promotions`, holds coupons and automatic offers alike.

| Field | Meaning |
|---|---|
| `code` | Null = **automatic offer**. Otherwise a **coupon**: stored trimmed and upper-cased, so codes are case-insensitive; unique per tenant among non-deleted rows (partial unique index). `A–Z 0–9 - _`, 6–32 chars for a code issued or changed now (review #6); codes issued under the old 3-char minimum keep working. |
| `type` | `percentage`, `fixed`, `free_delivery`, `buy_x_get_y`. |
| `value` | Percent (0 < v ≤ 100) for `percentage`; amount for `fixed`; for `buy_x_get_y` the percent off each reward unit (100 = free). Unused for `free_delivery`. |
| `buy_quantity`, `get_quantity` | Buy X get Y. |
| `product_ids`, `category_ids` | Scope. Both empty = the whole cart. Otherwise a line is eligible when its product is listed or its product's category is listed. For buy X get Y this is the **buy** set. |
| `get_product_ids`, `get_category_ids` | Buy X get Y reward set. Both empty = "the same items" (the buy set). |
| `branch_ids` | Empty = every branch. |
| `channels` | Any of `web`, `whatsapp`, `pos`. |
| `min_subtotal` | Order-level threshold (see §3). |
| `starts_at`, `ends_at` | Optional window, `[starts_at, ends_at)`. |
| `schedule` | Optional weekly windows `{days: 0–6 (Sun=0), start "HH:MM", end "HH:MM"}` in the **tenant's timezone**. `end <= start` spans midnight and belongs to the start day. This is how a happy hour is expressed. |
| `usage_limit`, `per_customer_limit` | Optional. |
| `usage_count` | Uses so far (every order a promotion applied to). |
| `cashier_may_apply` | Coupons only. Off by default: applying the coupon at the till needs `pos:discount` (or a manager's grant), like a manual discount (review #3). |
| `status` | `active` / `paused`. Deleting is a soft delete (`deleted_at`) so past orders and reports keep their reference and the code becomes reusable. |

The three offer shapes the issue names map onto it:

- **Buy X get Y**: `type = buy_x_get_y`, usually automatic.
- **Happy hour**: automatic `percentage` (or `fixed`) with a `schedule`.
- **Order-level threshold**: automatic `percentage`, `fixed` or `free_delivery` with `min_subtotal`. The automatic free-delivery offer with the lowest threshold drives the cart's progress bar.

Categories are **resolved to product ids when rules are loaded** (`loadPromotionRules`),
so every evaluator — server, browser, till — sees the same flat `productIds`
set and none of them needs the catalog tree.

## 2. One calculation

`src/lib/promotions.ts` is pure and client-safe (no server imports — the POS reaches
it through `@shared/*`). `src/lib/order-totals.ts` gains
`computeCheckoutTotals`, which calls it and then `computeOrderTotals` exactly once.
The storefront, the WhatsApp runner, the till and `placeOrder` call the same
function with the same rule objects, so the browser's or the till's total equals
the server's recomputation by construction. `computeOrderTotals` and
`computeCartTotals` are unchanged.

## 3. Evaluation order and stacking (decided)

All arithmetic is in **integer piastres**: every input amount is converted once with
`Math.round(x * 100)`, every split is integer, the result is converted back once.
No float accumulates.

For each line the starting amount is `computeLineTotal(line)`: the line's unit price
× quantity, less its manual POS line discount. The unit price is whatever the line
resolves to — with PR #209 merged that is the item's sale price plus modifiers.

The **merchandise subtotal** `M` = Σ those starting amounts. Every threshold —
a coupon's `min_subtotal`, a threshold offer, the free-delivery bar, and the
existing delivery-area minimum order — is measured against `M`, the whole cart,
before any promotion. A shopper who reaches "spend 500" keeps the offer even after
a coupon reduces the bill.

Steps, each working on what the previous steps left on each line:

1. Manual POS line discounts (already in the starting amount).
2. Automatic **buy X get Y** offers.
3. Automatic **percentage** offers (happy hour and thresholds).
4. Automatic **fixed** offers.
5. Automatic **free delivery**.
6. The **coupon** (at most one per order) — any of the four types.
7. The manual POS **order** discount and the **trade-account** discount — the
   existing order-level slot, now computed on the post-promotion subtotal. With no
   promotions this is exactly today's behaviour.

Within a step, rules run in id order (deterministic everywhere) — except buy X get Y,
see §4.

Stacking decisions:

- **Promotions with each other**: every eligible automatic offer applies; at most one
  coupon; the coupon applies after the automatic offers. Because each step only
  takes from what is left, the order can never go below zero.
- **With manual POS discounts**: both apply; line discounts first, the order
  discount last (it is an override a manager authorises on the final ticket).
- **With trade-account discounts**: both apply; the trade percentage is taken off the
  post-promotion subtotal, so it never discounts money already given away.
- **With item sale prices (PR #209)**: promotions apply on top of the sale price. A
  merchant who does not want both uses scope (exclude the product) — a per-coupon
  "exclude sale items" switch is out of scope.

## 4. Buy X get Y — the cheapest-item rule

Units are expanded one per quantity, each valued at its line's unit price.

- **Same items** (no reward set): from the `N` eligible units,
  `free = floor(N / (X + Y)) × Y`, and the **cheapest** `free` units are the rewards.
- **Different items**: rewards are the cheapest units of the reward set; the number
  of rewards `k` is the largest value with `k ≤ Y × floor(buyUnits / X)`, where
  `buyUnits` counts buy-set units *not* used as rewards (a unit is never both).

**One offer per unit (review #4).** A unit one buy-X-get-Y offer rewarded or counted
as a qualifying purchase is spent for every other buy-X-get-Y offer, the coupon's
included. Automatic buy-X-get-Y offers apply **best for the customer first**: each round
applies the offer that would take the most off the units still free (ties: lower id),
then the rest are judged again. B1G1 plus B2G1 on 3 × 100 therefore gives 100 off, not
200. Within one offer, the rewarded units are the cheapest and the qualifying units the
next cheapest.

The cheapest units are rewarded because that is the merchant-favourable industry norm
and it is deterministic (ties: lower line index first). Each reward unit's discount
is `round_half_up(unitPrice × value%)`, summed per line and capped at what the line
has left.

## 5. Rounding and allocation

- `percentage`: one rounding per promotion — `round_half_up(eligibleRemaining × v%)` —
  then **allocated** across the eligible lines by largest remainder, weighted by each
  line's remaining amount (ties: lower line index). Σ allocations equals the rounded
  discount exactly.
- `fixed`: `min(value, eligibleRemaining)`, allocated the same way.
- `free_delivery`: the whole delivery fee; it is never allocated to lines.

Every line-level promotion amount is stored **on the line** it came off:
`order_items.discount_amount` is the manual line discount plus the line's promotion
amounts, `order_items.line_total` is net of both, and `order_item_promotions` keeps
the split per promotion. This one decision is what makes the downstream consumers
correct without changing them:

- **Refunds** prefill and cap from `line_total` (already net), and `refund-vat`
  weights VAT by `line_total`, so returning a discounted item returns its
  discounted amount and its discounted VAT.
- **Fiscal (ETA)**: the document builder already reports `order_items.discount_amount`
  as the line's commercial discount (and restates it tax-exclusive for VAT-inclusive
  tenants). Promotions therefore appear as **line discounts**, never as
  `extraReceiptDiscountData`, which ETA would subtract after tax.
- **Recipe costing**: consumption follows quantities (unchanged); revenue per line is
  the net `line_total`.

## 6. VAT and service charge base

Unchanged rule, now stated for promotions: discounts reduce the **taxable base**.
`computeOrderTotals` is called once with the post-promotion, post-order-discount
subtotal; the service charge is a percentage of that; VAT is charged on
`subtotal + service charge` (or extracted from it when prices include VAT). The
delivery fee is outside the VAT base, so free delivery changes no VAT.
`orders.delivery_fee` stores the fee **charged** (0 when waived); the waived amount
is recorded on `order_promotions.delivery_discount`, so every fiscal identity
(`total = taxable + VAT + delivery`) holds unchanged.

## 7. Records

- No new column on `orders`: an order's promotion total is Σ `order_promotions`
  (line + delivery). (A column was tried and dropped — it changes the `Order` row
  type that existing fiscal fixtures spell out literally, and those tests stay
  unchanged.)
- `order_promotions` — one row per order × promotion: the promotion id (nullable, see §9),
  code and names as applied, type, line amount, delivery discount, customer id/phone
  the use was counted against, and an `over_limit` flag.
- `order_item_promotions` — amount per line per promotion.
- `orders.discount_amount` keeps its meaning (manual order discount + trade), so the
  existing discount report is untouched; a new promotions report sits beside it.

## 8. Usage limits — atomic

Uses are claimed inside `placeOrder`'s transaction, **after** the per-tenant advisory
lock that already serialises order numbering, with a conditional update:

```sql
UPDATE promotions SET usage_count = usage_count + 1
WHERE id = $1 AND (usage_limit IS NULL OR usage_count < usage_limit)
RETURNING usage_count
```

No row back = exhausted → the order is refused (`coupon_exhausted`) and nothing is
written. Two shoppers racing for the last use are serialised by the advisory lock
and, independently, by the row lock this update takes; exactly one wins. The lock
order (tenant advisory → promotion row) is the same on every path, so no deadlock.

A use is left only while `usage_count` **plus the uses tills are holding** (unredeemed,
unexpired `promotion_claims`, §9) stays under the limit.

Per-customer limit: earlier unreleased uses (`order_promotions` rows) whose
`customer_id` is the signed-in account **or** whose phone has the same `phoneKey()`
(`customer_phone_key`, migration 0059) as the order's — `01012345678`, `+201012345678`
and `00201012345678` are one customer (review #2). POS walk-in sales have no customer
and count only toward the overall limit.

**Released on cancel or reject (review #5).** When an order is cancelled or rejected —
always before fulfilment, `completed` is terminal — each of its `order_promotions` rows
gets `released_at` and `usage_count` goes down by one (`promotion.use_released`). A POS
sale is voided the same way. A released row no longer counts toward a per-customer
limit. Refunds never release a use: the goods were handed over.

## 9. POS — online claim, offline cache (review #1, #3)

Every till sale is appended to the device's event log and replayed to the server, and
a replay is never refused. A usage limit can therefore only hold if it is checked
**before** the sale.

- **Catalog pull.** `/api/pos/v1/catalog` returns the automatic POS offers for the
  device's branch (`promotions`) and the coupons live for the POS at that branch
  (`coupons`), each coupon with `codeHash` = sha256(`<tenantId>:<CODE>`) **in place of
  its code**, plus use counts as of the pull and the tenant timezone. The till matches a
  typed code by hash; its cache is not a list of codes.
- **Online (the till has a cashier session).** Applying a code calls
  `POST /api/pos/v1/promotions/claim`: the server checks the code (POS channel, branch,
  window, status) and that a use is left counting held claims, under the promotion's
  row lock, then holds one use for this device for 15 minutes (`promotion_claims`,
  `promotion.claimed`). A refusal (409 `coupon_*`) is final at the till. The sale event
  carries `couponClaimId`; its replay redeems the claim (once, only by the device that
  holds it) and counts the use without re-checking. An expired claim is still honoured
  and flagged `over_limit` if the use went elsewhere meanwhile.
- **Offline (the claim call cannot reach the server).** The code is matched in the
  cache and applied only while its cached remaining uses allow. The till adds to the
  pulled counts every sale it has rung since the pull could have counted them (all
  `sale.recorded` events from the first seq the server had not accepted when the pull
  started), so each offline sale spends a cached use. After each synced promoted sale
  the till pulls again to refresh the counts.
- **Authorisation.** Applying a coupon needs `pos:discount` or a manager's grant
  unless the coupon is `cashier_may_apply`. Live sales refuse without it; a replayed
  sale is never refused — it is recorded and `promotion.coupon_unauthorized` audited.
- **Replay recomputes.** The till's `appliedPromotions` say *which* promotions applied
  (availability is the till's call — it may have been offline); the server computes
  *how much* each took from the real rule and the sale's lines (dates, schedule,
  channel and limits lifted; type, value, scope and minimum kept). A claim for a
  promotion that does not exist, or for a different amount, is recorded at the
  server's figure and `promotion.replay_drift` holds both. A promotion deleted since
  the sale is treated as ended, not missing. A claim id that is not a UUID is dropped,
  never a queue-halting error.
- **Offline overrun.** A sale with no claim (the till was offline) whose use ran out
  meanwhile is accepted, `usage_count` still increments past the limit, the row is
  marked `over_limit`, and `promotion.limit_overrun` is audited.

## 10. Channels

- **Storefront**: a code field at checkout. `checkCouponAction` →
  `checkStorefrontCoupon` counts every try in the customer rate ledger first — 10 per
  client address per 15 minutes (50 a day) and 500 per store per hour from everywhere
  (`coupon_too_many_attempts`) — then looks the code up. A code that does not exist, is
  paused, or is not for this store's online channel, branch or hour all answer
  `coupon_invalid`, so a miss never reveals that a code exists; only a code usable here
  learns it is expired, not yet started or used up. It returns the rule; the browser computes with it. The order POST carries `couponCode`
  and `expectedPromotionIds` (the promotions the page showed as applied); if the server's
  set differs the order is refused as `promotion_changed` (nothing written) and the page
  re-reads the live offers — e.g. a happy hour that ended while the shopper typed. The
  comparison is by id, not amount: a browser cart can carry stale unit prices from
  localStorage, and an amount check would then refuse that cart forever. Amount-level
  agreement on the web comes with PR #209's `price_changed`, which reprices stale lines
  first. (`expectedPromotionDiscount` exists for callers that price from live data.)
  Automatic offers are served with the page and shown per line and in total; the cart
  drawer shows the free-delivery progress bar.
- **WhatsApp**: automatic offers apply (the runner computes the same totals and passes
  `expectedTotal`). **Codes are not accepted in the chat.** The bot's design (WhatsApp
  spec D5) is taps-only; the confirm step is a button message, and the one free-text
  field is the name. A shopper with a code finishes on the storefront (the delivery
  handoff already goes there).
- **POS**: §9.

## 11. Error messages (shopper-facing, English and Arabic)

`coupon_invalid` (unknown or paused), `coupon_expired`, `coupon_not_started`,
`coupon_exhausted` (overall or this customer's limit), `coupon_not_applicable`
(nothing in the cart qualifies, wrong channel or branch), `coupon_minimum_not_met`
(with the amount), `promotion_changed`.

## 12. Dashboard

`/dashboard/promotions`: list (with usage counts and remaining), create, edit, pause/
resume, delete. Permission `promotions:manage` (owner and manager). Every mutation emits
an audit event (`promotion.created|updated|paused|resumed|deleted`). Reports
(`/dashboard/analytics/financial`): a promotions table — uses, line discount, delivery
waived, per promotion over the period — beside the existing "Discounts given".

## 13. Existing behaviour

For a tenant with no promotions: the rule load returns nothing, every amount is the
same as before, no new rows are written. Proven by the existing ordering, POS, refund
and fiscal suites passing unchanged.

## 14. Combining with PR #209 (item sale prices)

- PR #209 decides a line's **unit price** (`computeEffectivePrice` in
  `catalog/pricing.ts`); this package starts from whatever unit price the line ends up
  with. Nothing here reads sale-price fields.
- Its `price_changed` refusal runs during line resolution, before promotions; the
  `promotion_changed` check runs after. A stale cart therefore reprices first, then
  re-shows the discount.
- Merge notes: both touch `placeOrder`'s line loop and the checkout POST body; the
  second to merge regenerates its migration number (`fix-drizzle-migrations`).

## 15. Decided during the build

- **Per-customer limits are coupon-only** (refused on save for an automatic offer): an
  automatic offer is shown before the shopper is known, so a per-customer cap could only
  ever surface as a refused order carrying a discount the shopper was already shown.
- **No `orders.promotion_discount_amount` column**: Σ `order_promotions` gives it, and a
  new `orders` column changes the `Order` row type that existing fiscal fixtures spell out.
- **Dashboard navigation**: the nav's per-role item lists are pinned by existing tests, so
  Promotions is reached from the Banners page and the financial report rather than a new
  nav entry. Adding the entry is a one-line change plus those tests' expected lists.
- **The till evaluates without its branch id**: the catalog pull already narrows rules to
  the device's branch and sends them with `branchIds: null`.
- **Dates are converted with the timezone database at the date itself** (review #7): a
  July start entered in December gets Cairo's summer offset.
- **Fiscal and refunds needed no code change**: storing promotion amounts on the lines is
  what the ETA builder and `refund-vat` already read; tests pin it.
- **WhatsApp**: a tenant with no offers keeps the runner's original pricing path.

## 16. Out of scope

Maximum-discount caps on percentage coupons; an "exclude sale items" switch; more than
one coupon per order; customer segments; bulk unique single-use codes; releasing uses
on refund (§8); WhatsApp code entry (§10); buy X get Y across modifier
selections (units are counted per product; variants of one product count as that
product); coupon state on a parked POS ticket (a recalled ticket re-enters the code);
releasing a till's claim when the cashier removes the code (it lapses after 15 minutes);
purging redeemed or expired `promotion_claims` rows.
