# Online Store Vertical (S1) — Design

**Date:** 2026-12-08 · **Issue:** #233 (part of #214) · **Status:** draft for spec review

Programme references: `docs/moai/specs/2026-12-06-easyorders-parity-and-roadmap-status-design.md`
§6.3 (the fifth vertical) and `docs/moai/plans/2026-12-06-easyorders-parity-program.md` §S1.

## Why

ServeOS's four verticals (restaurant, retail, pharmacy, timber) all assume premises:
branches, opening hours, pickup, and delivery areas drawn around a branch. The
seller EasyOrders serves has none of that. They run paid ads, take cash-on-delivery
orders from anywhere in the country, and hand the parcel to a courier. Today such a
seller has to invent a branch, set opening hours and draw delivery areas before
ServeOS will take an order.

S1 gives them their own vertical, `online_store`, so the shortest path is:
register → publish a product → receive an order shipped to an address. Nothing
about branches or opening hours.

## Done when

A new seller registers as an online store, publishes a product and receives an
order shipped to an address, without touching branch or opening-hours settings.

## Decisions

### D1. Capabilities, and one more than the programme listed

`online_store` is added to `src/server/verticals/registry.ts`.

| Capability | restaurant | retail | pharmacy | timber | online_store |
|---|---|---|---|---|---|
| `variants`, `stockTracking`, `inventory` | as today | as today | as today | as today | **on** |
| `modifiers`, `serviceCharge`, `recipes`, `prescriptionUpload`, `pharmacistReview`, `dimensionalProducts`, `unitsOfMeasure`, `tradeAccounts`, `taxClasses` | as today | as today | as today | as today | **off** |
| `shipping` (new) | off | **on** | **on** | off | **on** |
| `landingPages` (new) | off | off | off | off | **on** |
| `orderProtection` (new) | **on** | **on** | **on** | **on** | **on** |
| `premises` (new, not in §6.3) | **on** | **on** | **on** | **on** | off |

`premises` is added because three behaviours in this package differ for a seller
without a shop, and the programme rule is that behaviour switches on a capability,
never on the vertical's name:

- registration creates one implicit branch;
- the setup checklist drops the branch and opening-hours steps;
- the storefront offers neither pickup nor branch delivery, and the dashboard hides
  the branch screens (Branches nav item; hours and delivery areas in ordering settings).

`landingPages` and `orderProtection` are declared only. Nothing reads them in S1;
S4 (landing pages) and G6 (order protection) give them behaviour. Declaring them now
fixes the capability shape every later package codes against.

`shipping` is on for retail and pharmacy, but changes nothing for them until a
merchant creates a shipping zone (D4). Their existing tests prove that.

### D2. Terminology (English / Arabic)

| Term | English | Arabic |
|---|---|---|
| businessNoun | store | متجر |
| catalogNoun | Products | المنتجات |
| storefrontHeading | Products | المنتجات |
| businessTypeLabel | Store type | نوع المتجر |
| notFoundTitle | Store not found | المتجر غير موجود |
| gettingReadyBody | This store is getting ready. Check back soon! | المتجر قيد التجهيز، عد قريباً! |
| emptyCatalogTitle | Products coming soon | المنتجات قريباً |
| emptyCatalogBody | This store hasn't published any products yet. | لم ينشر هذا المتجر أي منتجات بعد. |
| statusPreparing | Being packed | قيد التجهيز |
| statusReady | Ready to ship | جاهز للشحن |

Accent `#7C5CFF` (distinct from the four existing accents). Checkout adjustments: VAT
only. WhatsApp CTA shown, like every vertical.

### D3. Onboarding

- The register vertical picker gains an "Online store" card (name label "Store name").
- `registerTenant` creates one branch in the same transaction when the vertical's
  `premises` capability is off: named after the store, no address, empty opening
  hours, accepting orders. An empty opening-hours array already means "always open"
  (`withinOpeningHours`), so the storefront is open unless the seller pauses it.
  The branch is audited as `branch.created` with `implicit: true`.
- The `vertical` Postgres enum gains `online_store` (`ALTER TYPE … ADD VALUE`, which
  the migration runner lifts out and commits first — `src/db/migration-sql.ts`).
- Setup checklist (`src/lib/onboarding.ts`): with `premises` off the steps are
  *Publish products* → *Add a shipping zone* → *Start accepting orders*. With
  `premises` on the four existing steps are unchanged.
- Ordering settings (`/dashboard/settings/fulfillment`) with `premises` off shows VAT
  and one "Accepting orders / Paused" switch for the store; no hours, no areas.
  The Branches nav item is hidden.

### D4. Fulfilment by shipping

**New fulfilment type `shipping`** (`fulfillment_type` enum value), next to `pickup`
and `delivery`. An order ships to an address inside a *shipping zone*.

**Shipping zones** — new module `src/server/shipping/`, new tenant table
`shipping_zones` (FORCE RLS, isolation policy, isolation test):

| Column | Meaning |
|---|---|
| `name_en`, `name_ar` | Zone name ("Cairo & Giza") |
| `areas text[]` | Covered governorates or areas, free text, at least one |
| `fee numeric` | Shipping fee |
| `free_shipping_threshold numeric null` | Merchandise subtotal at or above which shipping is free |
| `eta_min_days`, `eta_max_days int` | Estimated delivery time in days (1 ≤ min ≤ max ≤ 60) |
| `is_active`, `sort_order` | Visibility and order |

Rules (service-enforced, typed errors): an area belongs to at most one active zone
of a tenant, so an address resolves to exactly one fee. Areas are compared by
`areaKey` (`src/server/shipping/areas.ts`): case- and space-insensitive, and for
Arabic the interchangeable letter variants are folded (ة/ه, أ/إ/آ/ٱ → ا, ى/ي) with
diacritics and tatweel ignored, so "الجيزة" and "الجيزه" are one area. The same key
matches the shopper's governorate at checkout. Arabic and English names of the same
place ("الجيزة" / "Giza") are still **distinct** areas: nothing in free text says they
are one place. That ends when the governorate registry from the checkout
configuration package (G4) lands and areas become its codes (see *Alignment with
structured areas*). Zone saves take a per-tenant advisory lock before the overlap
check, in the same transaction as the write, so two concurrent saves cannot both
claim an area; fee and threshold are non-negative; managing zones requires the `shipping`
capability. Every create/update/delete emits `shipping.zone.created|updated|deleted`.

Managed at `/dashboard/settings/shipping` ("Shipping" tab), gated by the existing
`fulfillment:manage` permission (owner and manager, the roles that already manage
delivery areas) and shown only when the vertical has `shipping`.

**When shipping is offered.** Checkout offers `shipping` when the vertical has the
`shipping` capability **and** the tenant has at least one active zone. With
`premises` off it is the only option. With `premises` on (retail, pharmacy) it is
offered beside pickup and delivery. Restaurants and timber never see it.

**Placing a shipped order** (`placeOrder`):

- refused with `shipping_not_available` when the capability is off or the zone is
  unknown/inactive; refused with `area_not_shipped` when the chosen governorate is
  not in the zone;
- the address is required: governorate (from the zone's list), city/district, street
  address; building/floor and landmark optional; each trimmed and length-capped;
- a shipped order is not scheduled (`scheduledFor` refused): it ships, it is not
  timed to a slot. For the same reason opening hours do not bound it — only the
  branch's pause switch (and `isActive`) does, so a retailer's shipping keeps
  taking orders overnight while pickup and delivery keep today's hours rule;
- fee = `computeShippingFee` in `src/lib/order-totals.ts`: the zone fee, or 0 when the
  merchandise subtotal after discounts reaches the free-shipping threshold. It flows
  into `computeOrderTotals` in the existing `deliveryFee` slot, so totals, receipts,
  fiscal documents and reports treat it exactly like a delivery fee. Like every
  delivery fee in ServeOS today it is added **after** VAT and bears no VAT: the ETA
  receipt carries it as the delivery fee line with no `taxableItems`. Changing that
  is a tax decision for the owner (see *Owner decisions* below), not this package's;
- e-invoicing: a shipped order's fee uses the tenant's existing `feeLines.delivery`
  configuration — there is no separate shipping fee line. The fiscal design is
  fail-closed (a non-zero fee with no configuration is `FeeLineConfigMissingError`,
  never a dropped charge, and the tenant configures it), so with ETA active the
  online-store setup checklist adds *Configure the delivery fee for e-invoicing*
  (linking to the Fiscal screen, done once `feeLines.delivery` is set) before
  *Start accepting orders*;
- the order snapshots: `shipping_zone_id`, `shipping_zone_name_snapshot`,
  `shipping_address` (jsonb), `shipping_eta_min_days`, `shipping_eta_max_days`; and,
  so every existing screen shows the destination without change,
  `delivery_area_name_snapshot` = governorate and `delivery_address_text` = the
  flattened address.
- With `premises` off, an order for `pickup` or `delivery` is refused
  (`fulfilment_not_offered`) on **every** channel — web, WhatsApp and POS.
- **WhatsApp bot.** With `premises` off the bot never asks "Pickup or delivery?":
  checkout (and any fulfilment or confirm step left over in a conversation) mints the
  existing storefront handoff, whose checkout offers shipping only and collects the
  address. The bot never places an order for such a store itself.
- **The implicit branch is fixed.** With `premises` off `createBranch` and
  `deleteBranch` (which deactivates) refuse with `capability_not_enabled`, and the
  branch pages redirect to the shipping settings. Renaming it and the pause switch
  stay available.
- **POS orders queue.** Shows `shipping` as "Shipping" and its `out_for_delivery` as
  "Shipped". A ready shipped order gets no button: the server moves it only to
  `out_for_delivery`, which the POS status endpoint does not take, so it is marked
  shipped from the dashboard; the till completes it once shipped. Pickup and delivery
  are unchanged.

**State machine.** No new states (courier states come with S6). The only change:
`ready → out_for_delivery` is allowed for `shipping` as it is for `delivery`. For a
shipped order `out_for_delivery` reads "Shipped" / "تم الشحن" everywhere it is shown:
the shopper's order page, the storefront's recent-order strip, the customer's account
order list, the dashboard status badge and the POS queue.
Pickup and delivery paths are unchanged.

**Alignment with structured areas.** A structured governorate/area list is being
built on another branch (G4, `src/server/checkout-config`). It does not exist on this
base, so `areas` is free text. When it lands, `areas` becomes a list of governorate
codes from that registry (a data migration maps names to codes; the zone table keeps
its shape), and the checkout governorate picker reads names from the registry in the
shopper's language instead of the merchant's own spelling.

### D5. Storefront template `store`

`OnlineStoreStorefront` is built from the shop template (`StorefrontShell` +
`ShopBrowser`): no branch selector, no opening-hours banner or label, the hero shows
the shipping estimate across active zones ("Delivery in 2–5 days"). Paused stores
show the existing paused state. Opening hours never show the store "Closed": with
`premises` off the storefront and checkout read the branch through
`storefrontHoursView` (`src/server/branches/slots.ts`), which empties its hours —
"always open" — so only the pause switch closes it, as only the pause switch stops a
shipped order. The descriptor's `storefront.template` type widens to
`"menu" | "shop" | "store"`.

Checkout for shipping collects the full address and shows the zone fee (or "Free")
and the delivery estimate, in Arabic and English through `src/lib/i18n`. The
dictionary parity test covers the new keys. The order status page, the customer's
account order list and the WhatsApp order message gain the shipping wording.

### D6. Marketing

A sixth trade tab, "Online store" / "متجر إلكتروني", in
`src/app/(marketing)/_content/trades/online_store.ts`, both languages, stating only
what exists after S1: online storefront, cash on delivery, shipping zones with fees,
free-shipping thresholds and delivery estimates, variants and stock, Arabic and
English, orders dashboard. Couriers, landing pages, themes, pixels and order
protection are **not** claimed (no "Soon" chips either: the programme rule is that
the site claims a feature only once it is in production).

The demo band and screenshot matrix stay on the four trades that have demo tenants
(`DEMO_TRADES`); there is no online-store demo tenant in S1.

## Owner decisions (open)

- **VAT on delivery and shipping fees.** Every delivery fee in ServeOS — and so every
  shipping fee — is added after VAT, bears no VAT, and is sent to ETA as a fee line
  with no `taxableItems`. Whether Egyptian VAT should apply to these fees is a tax
  question for the owner (with the accountant). Making them taxable would move the fee
  into `computeOrderTotals`' taxable base and give the fee line a T1 tax in
  `src/server/fiscal/build-document.ts`; it applies to delivery and shipping together
  and is not part of S1.

## Out of scope (separate packages)

- Couriers, waybills, tracking numbers, courier order states, returns — **S6**.
- Landing pages — **S4**; themes and the customizer — **S2**; sections — **S3**.
- Structured governorate/area registry and configurable checkout fields — **G4**.
- Order protection (blocklist, limits, delivery score) — **G6**.
- Per-order wallet pricing for online sellers — **E1** (decision T3).
- An online-store demo tenant and marketing screenshots for it.
- Taking a shipped order **in** the WhatsApp chat or at the POS (address capture,
  zone choice): the bot hands off to the storefront and the POS only advances
  orders placed elsewhere. Premises verticals keep today's pickup/delivery there.
- Arabic dashboard copy: the merchant dashboard is English-only today.

## Testing

- Registry: capability matrix for all five verticals; `premises` off only for
  `online_store`; `landingPages` only for `online_store`; `orderProtection` everywhere;
  enum ↔ `VERTICAL_IDS` parity.
- Onboarding: an online store registers with exactly one implicit, always-open,
  accepting branch and its audit event; the four existing verticals still get none.
- Shipping zones: CRUD, validation, overlap, capability gate, audit events, RLS
  isolation as a non-superuser.
- `placeOrder`: shipped order with fee, free-shipping threshold, area outside zone,
  inactive zone, capability off, missing address, scheduled shipping refused,
  pickup and delivery refused for an online store on every channel; existing ordering
  tests unchanged. WhatsApp bot hands an online store's checkout to the storefront;
  branch create/delete refused without premises; POS queue wording and transitions;
  concurrent zone saves; Arabic area spellings; storefront never closed by hours.
- `computeShippingFee` unit tests; state machine for `shipping`.
- Dictionary parity; storefront template renders in both languages.
- Playwright: register an online store, publish a product, add a zone, place a
  shipped order (runs if the e2e environment is available).
