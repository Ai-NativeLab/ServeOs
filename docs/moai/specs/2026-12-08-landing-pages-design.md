# Single-Product Landing Pages — Design and Plan

**Date:** 2026-12-08
**Issue:** #239 (S4, part of #214)
**Branch:** `feat/239-landing-pages` (stacked on `feat/238-sections-pages`)
**Status:** decided — every default below is a decision, not an open question.

## 1. Scope

A merchant turns one product into its own page at `/lp/<slug>` — built from blocks,
with the order form inline and a fixed buy button on phones — and a shopper orders
from it without leaving it. Orders placed there are attributed to the landing page.

## 2. Capability

No `landingPages` capability exists on this base, so one is added to
`VerticalCapabilities` and is **on for every vertical** (restaurant, retail,
pharmacy, timber). The service and the storefront route both check it, so a future
vertical can switch it off in the registry alone. No plan gate: the capability is the
only switch (issue scope).

## 3. Blocks (the section model of #238, extended)

Landing documents are parsed by the same `parsePageDocument`, with kind `landing`
and their own allow-list:

| type | settings |
|---|---|
| `gallery_hero` | headline, subheadline (en/ar), `imageUrls` (≤ 6, store media only) shown after the product's own image |
| `benefits` | heading (en/ar), `items[]` (≤ 10) of text (en/ar) |
| `video` | as in #238 (YouTube / Vimeo only, embed built by us) |
| `faq` | as in #238 |
| `text_image` | as in #238 |
| `order_form` | heading, button label (en/ar) — **exactly one, never hidden** |
| `buy_bar` | label (en/ar) — at most one; a fixed bottom bar on phones (`sm:hidden`) that jumps to the form |

**Reviews are not on this base**, so there is no reviews block (as in #238).
Plain text and URL rules are #238's, unchanged.

## 4. Storage

`landing_pages` (FORCE RLS): `id`, `tenant_id`, `product_id` (fk products, cascade — a page goes with its product),
`slug` (unique per tenant, same rules as custom pages), `draft`, `published`,
`previous`, `published_at`, `published_by`, `view_count integer default 0`,
`created_at`, `updated_at`. New small table.

`orders.landing_page_id uuid NULL` — attribution. No tracking attribution exists on
this base (no UTM / source column), so the id is stored on the order. Added as a
nullable column with no default (a catalog-only change in Postgres, no rewrite) and
deliberately **without** a foreign key or index: either would scan or lock `orders`
during the deploy. Merchants never delete landing pages (unpublish only), so the id
only dangles if the product itself is deleted; the per-page order count filters by `tenant_id` first.

## 5. One-page checkout — the same path

The inline form is the storefront's own `CheckoutForm`, given three optional props
(all absent on `/checkout`, which is unchanged):

- `fixedCart` — the landing page's own one-line cart (product, variant, quantity),
  instead of the browser cart; the shopper's storefront cart is never touched;
- `extraBody` — `{ landingPageId }`, merged into the order POST;
- `onPlaced` — the inline confirmation (order number, link to its status page),
  instead of navigating away.

It posts to the same `/api/orders` route and so the same `placeOrder`: the same
validation, totals, promotions, stock, delivery areas, slots, payment methods
(cash and the configured offline methods with receipt), prescription and fiscal
behaviour. The route accepts `landingPageId` only as a UUID; `placeOrder` stores it
only when that page exists in this store and is published (RLS-scoped lookup in the
order's transaction) — otherwise the order is placed unattributed, never refused.
The checkout data (branch, pricing, methods, slots, fiscal flag) is loaded by one
helper shared with `/checkout`. A store with several branches shows a branch picker
first, like the checkout.

## 6. Storefront route `/lp/[slug]`

Storefront surface only; published page of a live product → rendered; unpublished,
unknown, or a product no longer published → 404. Preview uses the theme customizer's
preview links (noindex, no-referrer), as #238. A live (non-preview) render increments
`view_count` (a counter, not an audit event — allowlisted with that reason; it never
fails the page).

## 7. Service (`src/server/landing`) and dashboard

`createLandingPage(product)` (default blocks from the product), `saveLandingDraft`,
`publishLanding`, `revertLanding`, `unpublishLanding`, `duplicateLanding`, all
audited (`landing.*`); `listLandingPages` with views and order counts;
`getPublishedLanding`, `getLandingDraft`, `recordLandingView`.

Dashboard: Settings → "Landing pages" (after Pages, `storefront:design`): create from
a product, list with status / views / orders / link, editor = the #238 page editor
with the landing block types and preview, publish with before/after confirmation,
duplicate.

## 8. Out of scope

Reviews block; per-page pixels / UTM capture / ad-platform tracking settings (no
tracking module on this base — the page id on the order is the attribution);
A/B variants; multi-product landing pages; custom domains per landing page; bundles
or landing-only prices (prices are the catalog's, so totals match the store).

## 9. Plan (one commit per item, test-first)

6. Capability, block schemas, table + RLS, service, `/lp/[slug]` with blocks and buy bar.
7. One-page checkout: `CheckoutForm` props, shared checkout context, `landingPageId`
   through the route into `placeOrder` (same path) with tests.
8. `orders.landing_page_id` attribution (migration, validation, counts).
9. Dashboard: create from product, edit with preview, publish, duplicate, views and orders.
Then tsc, eslint, targeted tests, full suite, e2e (editor + landing-page order), `next build`.
