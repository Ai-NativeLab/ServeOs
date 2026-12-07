# Conversion tools — design (G10, issue #237)

**Status:** decided. **Date:** 2026-12-08. **Plan:** `docs/moai/plans/2026-12-08-conversion-tools.md`.
**Builds on:** the promotions engine, `docs/moai/specs/2026-12-07-coupons-promotions-design.md`
(referred to below as "the coupons spec"). Everything that spec decides still holds; this
document only adds.

Six tools: quantity offers, bundles, cross-sell (with a post-purchase offer), an exit or
idle offer, honest urgency, and the dashboard that configures them. Where a choice
existed, one was made.

## 0. Product decision: nothing fake, ever

Every urgency or social-proof element a shopper sees is computed from a real record of
that store at the moment it is served:

- **No fake visitor counts** ("12 people are looking at this") — ServeOS has no such
  record, so the element does not exist.
- **No fake stock.** "Only N left" is `products.stock_quantity` of a product whose
  `track_stock` is on — never a number chosen to look scarce.
- **No invented names or places.** "Recently ordered" is built from real completed orders
  of that store, and shows the product and the delivery area only — never a customer
  name, phone, email or address line.
- **No fake deadlines.** A countdown appears only where a real promotion has a real
  `ends_at`; a countdown that restarts on reload cannot be built from this data.

Every one of these is **off by default** (§6), so a tenant that never opens the settings
sees exactly the storefront it had.

## 1. Where each new discount sits in the stacking order

The coupons spec §3 steps, with this package's additions in **bold**:

1. The line's starting amount: unit price × quantity, less the manual POS line
   discount — **and, for the components of a bundle, less the bundle's allocated
   discount (§3).** The bundle is a price, not a promotion: it is fixed before any
   promotion runs.
2. Automatic **buy X get Y** (bundle component lines never take part).
3. **Automatic quantity offers (§2)** — new step, after buy X get Y and before the
   percentage offers.
4. Automatic **percentage** offers.
5. Automatic **fixed** offers.
6. Automatic **free delivery**.
7. The **coupon** (at most one).
8. The manual POS **order** discount and the **trade** discount.

The merchandise subtotal `M` (every threshold: `min_subtotal`, the free-delivery bar, the
delivery area minimum) is Σ step-1 amounts, so **a bundle counts at its bundle price** and
a quantity offer never moves a threshold (it is a promotion, after `M`).

Line allocation is unchanged: every amount a step takes is stored on the line it came
off (`order_items.discount_amount` grows, `order_items.line_total` is net), so refunds,
refund VAT and the ETA builder read the right numbers without change. The bundle
discount is the one new line amount; it is recorded per component in
`order_item_bundles` (§3) and is part of the component's `discount_amount`.

### Bundle lines and promotions

A component line carries `bundled: true` into the evaluator. It is eligible **only for a
whole-cart rule** (no product or category scope): whole-cart percentage, fixed, free
delivery and coupons apply to a bundle exactly as to any other money in the cart. A
scoped rule, buy X get Y and a quantity offer never see bundle lines — the bundle already
is the deal, and a category-scoped rule would otherwise reach a bundle through its own
category. This rule is what lets the storefront and the till evaluate a bundle as ONE
line while `placeOrder` evaluates its components and still reach the same totals: a
whole-cart rule's rounding is done once on the eligible sum, which is the same either way,
and the allocation across lines only changes which line carries which piastre.

## 2. Quantity offers

**Model.** A new promotion type `quantity_tiers` in the existing `promotions` table, plus
one nullable column `promotions.tiers jsonb`:

```json
[{ "minQuantity": 2, "kind": "percent",    "value": "10.00" },
 { "minQuantity": 3, "kind": "percent",    "value": "15.00" }]
[{ "minQuantity": 2, "kind": "unit_price", "value": "90.00" }]
```

Decided rules:

- **Automatic only** (a code is refused on save) and **scoped to products** (1+
  products, no categories, no whole-cart quantity offer). All tiers of one offer have the
  same kind. 1–5 tiers, `minQuantity` ≥ 2 and strictly increasing; percents in (0, 100]
  and strictly increasing; unit prices strictly decreasing.
- **The tier is chosen per product by the product's total quantity in the cart** —
  all its lines (variants and modifier choices count as that product; units a buy X get
  Y offer rewarded count too: the shopper took them). The highest tier whose
  `minQuantity` ≤ that quantity applies to **every unit** of the product (buy 3, all 3
  get 15%; not "the third one").
- `percent`: `round_half_up(Σ remaining of the product's lines × p%)`, once per product,
  allocated across its lines by largest remainder weighted by remaining (coupons spec §5).
- `unit_price`: the price of one base unit at that tier. **Resolved when the rules load**
  (exactly where categories are resolved to product ids, so every evaluator — server,
  browser, till — sees the same flat rule): `amountOff = product.base_price − tier price`.
  Each unit that is not a buy-X-get-Y reward loses `amountOff`, capped at what its line
  has left. Modifiers add on top of the tier price; a branch price override keeps the
  same amount off. `unit_price` tiers need exactly one product, which must not be
  dimensional and must not have variants (whose prices differ), and every tier price must
  be below the product's base price — all checked on save.
- **One quantity offer per product.** Two live offers naming the same product are refused
  on save; if they still meet (one paused then resumed after the other was created), the
  lower id wins and the other skips that product, on every evaluator.
- Branch, channel, window, schedule, usage limit and status work exactly as for any
  automatic offer, so storefront, WhatsApp and POS agree by construction (the till already
  caches automatic offers with its menu; replay recomputes from the real rule).
- **Display.** The product sheet lists the live tiers as selectable chips ("2+ · 10% off",
  "3+ · 90.00 each"); choosing one sets the quantity. The cart and checkout show the offer
  per line like any promotion.

## 3. Bundles

**Model.** A bundle is a **product** (so it has a name in both languages, an image, a
category, a place in the menu, branch availability and a branch price override like any
product) that has rows in a new table:

`product_bundle_components (tenant_id, bundle_product_id, component_product_id,
component_variant_id null, quantity ≥ 1, sort_order)` — FORCE RLS.

The bundle product's `base_price` (or branch override) is the **bundle price**. Decided
constraints, checked on save: 2–10 component rows; a component is not itself a bundle
(no nesting) and not the bundle; components are not dimensional and have no
*required* modifier groups (a bundle line carries no modifier choices); a component with
variants names one variant; the bundle product does not track its own stock and has no
options or variants of its own. A component must be a **published** product (one the
store sells): it is resolved through the same live-catalog path as any line, so an
unpublished or branch-unavailable component makes the bundle unavailable (the menu shows
it sold out) rather than selling something the store has withdrawn.

**Selling.** The cart holds a bundle as ONE line (`productId` = the bundle). `placeOrder`
expands it into one `order_items` row per component, each with the component's own live
unit price × (component quantity × bundle quantity). Then:

- **Bundle discount** = Σ component gross − bundle price × bundle quantity, allocated to
  the component lines by largest remainder weighted by each component's gross (ties:
  lower index). It is a price, so it is part of each component's starting amount (§1 step 1)
  and of its `discount_amount`. **A bundle never costs more than its parts:** if the parts
  got cheaper than the bundle price, the discount is 0 and the shopper pays the parts. The
  storefront and till show the **effective** bundle price `min(bundle price, Σ parts)`,
  computed by the same pure helper (`src/lib/bundles.ts`).
- A manual POS line discount on a bundle line is allocated across its components the
  same way (it is on top of the bundle price).
- `order_item_bundles (order_item_id, bundle_product_id, bundle_line, name_en, name_ar,
  bundle_discount)` records which bundle each component row came from (`bundle_line` =
  the cart line index, so two of the same bundle in one order stay one group) and its
  share of the bundle discount. A side table, so the `OrderItem` row type that fiscal
  fixtures spell out does not change and `order_items` is never rewritten.
- **Stock** is deducted per component through the unchanged `deductForOrderLine`; the
  out-of-stock refusal is judged per component. **Recipes** follow the component's
  inventory links. **Fiscal (ETA)** lines are the components, each with its list price and
  its discount (the bundle share plus any promotion) — no extra receipt discount.
- **Availability.** A bundle is available when every component is available at the
  branch and in stock for the component quantity; the storefront's "in stock" for a
  bundle is that.
- **Index alignment.** `PlaceOrderResult.itemIds` stays index-aligned with the input
  lines (a bundle line's entry is its first component's id); the full mapping is
  `itemIdsByLine`. The till's per-line evidence (manual line discounts, its
  `appliedPromotions.lineAmounts`) keeps meaning "per cart line"; replay recomputes
  promotion amounts on the expanded lines anyway (coupons spec §9).
- **Replay.** The till sends the bundle line with its snapshot price. If the live
  effective bundle price disagrees, the till wins: the components are allocated to the
  snapshot's line total instead. If the bundle no longer exists, the line is recorded
  from its snapshot as one line (no component stock moves) and `pos.replay.price_drift`
  lists it, exactly as any vanished product.

**Refunds of part of a bundle.** Refunds already work per order item, capped at the
item's net `line_total`. A component of a bundle is an order item, so returning one
component refunds that component's **allocated net amount** (its share of the bundle
price, after any promotion) and restocks that component; returning every component
refunds exactly what was paid for the bundle. Nothing re-prices the remaining components
(the shopper keeps the bundle price on what they keep). No code change: pinned by a test.

## 4. Cross-sell

- **Merchant-chosen:** `product_related (tenant_id, product_id, related_product_id,
  sort_order)`, up to 8 per product, FORCE RLS.
- **Fallback — "often bought together"** (setting `crossSell.oftenBoughtTogether`, **off by
  default**, so a store that never set anything shows nothing new): when a product has no
  merchant-chosen related products, the products that appeared most often in the same **completed** orders of the
  store in the last 90 days (at least 2 co-occurrences, most recent 500 such orders
  scanned), published and available only. Computed on request, cached per request; no
  table.
- **Shown** on the product sheet ("Goes well with") and in the cart drawer (suggestions for
  the whole cart, products already in the cart removed, at most 4). Adding one marks the
  cart line `origin: "cross_sell"`, which the order records in `conversion_events` for the
  uptake report.
- **Post-purchase one-time offer.** This base has **no order-edit rules**, so the offer
  creates **a new order linked to the first** (`order_links`, kind `post_purchase`), not an
  edit. Configured per store: a product and a coupon (an existing live web coupon,
  optional), shown on the order confirmation page while the first order is still
  `pending` and at most 15 minutes old, once per order. Accepting places the linked order
  through `placeOrder` (same customer, branch, fulfilment, address and payment method
  `cash`) with the delivery fee waived as a delivery the first order already pays for —
  recorded as `delivery_fee = 0` on the linked order. Through the coupon engine, the
  coupon's limits and stacking apply unchanged. Off by default.

## 5. Exit or idle offer

Settings (`tenant_settings.data.conversion.exitOffer`): `enabled` (default **false**), a
coupon code (must name a live coupon for the web channel when saved), `messageEn`,
`messageAr`. Shown **once per browser session** (sessionStorage) on the checkout page,
when the shopper is about to leave: on a pointer device, the pointer leaves the top of the
window (exit intent); on a touch device, 45 seconds without interaction. The offer shows
the message and the code with an "Apply" button that hands the code to the checkout's
existing coupon field (a DOM event, so `CheckoutForm.tsx` changes by a few lines). The
discount is the coupon's — same engine, same limits, same server recomputation.

## 6. Honest urgency

Settings (`tenant_settings.data.conversion.urgency`), all off by default:

- **Low stock badge** — `lowStockThreshold` (null = off). Shown on the product sheet when the product tracks stock and `0 < stock_quantity ≤ threshold`: "Only N left".
  Variant products show it from the product-level stock only.
- **Countdown** — `countdown` (default false). On the product sheet, only when a live
  automatic offer that reaches this product (scope includes it, or whole cart) has an
  `ends_at` within the next 72 hours: "Offer ends in 5h 12m", counting down to that
  instant. Nothing else may produce a countdown.
- **Recently ordered** — `recentOrders` (default false), `windowHours` (default 48,
  1–168), at most 3 popups per session, 20 s apart, first after 15 s. Built from the
  store's orders with status `completed` placed inside the window: product name (both
  languages), the delivery area name when it was a delivery (nothing for pickup), and how
  long ago. The endpoint's payload has no customer field at all — pinned by a test.

## 7. Dashboard

Permission `promotions:manage` (owner and manager) on every page and action, and every
mutation audited by its service:

- **Quantity offers** are promotions: the existing promotion form gains the type
  "Quantity offer (tiers)" and a tier editor (`promotion.created|updated` as today).
- **`/dashboard/promotions/conversion`** (linked from Promotions) — one page with a section
  per tool: bundles (choose a product as the bundle and up to 6 component rows;
  `bundle.components_set`, `bundle.removed`), cross-sell (related products per product,
  the often-bought-together switch; `cross_sell.related_set`), the post-purchase offer, the
  exit offer and honest urgency (`conversion.settings_updated` with before/after).
- **Uptake report** at the top of that page, last 7/30/90 days: quantity offers (orders,
  discount — `order_promotions`), bundles (bundles sold, orders, bundle discount —
  `order_item_bundles`), cross-sell adds and orders (`conversion_events`), post-purchase
  orders and revenue (`conversion_events` + the linked orders), exit offer coupon uses
  (`order_promotions` by the configured code). Cancelled and rejected orders are left out.
  The low-stock badge, countdown and recently-ordered popup record no views, so they are
  not measured (no view tracking — out of scope).

## 8. Existing behaviour

A tenant using none of this loads no `quantity_tiers` rule, has no bundle component rows,
no related products and every setting off: the evaluator takes the same path, `placeOrder`
writes the same rows, and the storefront renders the same markup. Proven by the existing
promotions, ordering, POS, refund and fiscal suites passing unchanged.

## 9. Out of scope

Mix-and-match quantity offers across several products (each product counts alone);
quantity offers as coupons; nested bundles; bundles with modifier choices or customer-
chosen components ("pick any 3"); bundle stock as its own counter; editing a pending
order in place (post-purchase uses a linked order); view/impression tracking for the
urgency elements; A/B testing; personalised recommendations; WhatsApp display of tiers,
bundles or cross-sell (WhatsApp prices bundles and quantity offers correctly through the
engine, it just does not advertise them); sale-price end dates as countdown sources (item
sale prices, PR #209, are not on this base — once merged, a sale price with an end date
becomes a second countdown source).

## 10. Review decisions (2026-12-08)

An independent review of the first build changed these points; where they
differ from the sections above, this section wins.

- **Replay of a bundle (§3).** When the till's price disagrees with the live
  effective bundle price, the till's price is booked as it is — never capped at
  today's parts. Below the parts it is the ordinary bundle discount; above
  them each component's unit price is raised to carry its share (by gross,
  rounded up to a whole piastre per unit, the rounding returned as a bundle
  discount), so every line still reads unit × quantity − discount = net. The
  `pos.replay.price_drift` event lists the line under `driftedLines` with the
  till and live unit prices.
- **Subtotal (§1).** `placeOrder` sums line totals in whole piastres.
- **Scoped offers and bundles (§1–§2).** A product-scoped offer, buy X get Y or
  quantity offer naming a bundle product is refused on save (it could never
  apply). "One live quantity offer per product" is checked under a per-tenant
  advisory lock.
- **Bundle availability (§3).** A component that later gains active variants
  (with none named) or a required choice makes the bundle unavailable on the
  menu and refused at checkout; one predicate serves save, menu and sale.
- **Often bought together (§4).** Two components of the same bundle line never
  pair with each other.
- **Post-purchase (§4).** The linked order carries the first order's
  `scheduledFor` and fulfilment; the first order is read under a row lock; the
  offer is not shown when the branch would refuse an order for that time; when
  the first order is cancelled or rejected, the linked order is cancelled in the
  same transaction (a paid one exactly as any paid order is cancelled here, its
  payment record kept for the refund). Both dashboard order pages show the link.
- **Coupons the offers hand out (§4–§5).** The exit-offer and post-purchase
  coupons need a per-customer limit, and are re-checked as live on every render
  (the offer hides otherwise). Neither code is in the page: the post-purchase
  card only says a discount applies; the exit offer fetches its code from
  `POST /api/storefront/exit-offer` when it fires, keyed by a per-tab checkout
  session id and rate-limited per session and client address
  (`exit_offer_reveal`).
- **Honest urgency (§6).** The low-stock badge sends only "low" unless the store
  turns on `lowStockShowCount`, then the count for products at or below the
  threshold. "Recently ordered" never shows a prescription-only product (nor
  counts its order), shows nothing below five qualifying orders in the window,
  names an area only with three or more of them, and gives the time to the hour.
