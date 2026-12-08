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

Decided with `feat/233-online-store-vertical` (which adds the same field): landing
pages are on for **every** vertical, `online_store` included. When both branches
merge, `types.ts` / `registry.ts` / `registry.test.ts` conflict textually (both add
`landingPages`); keep one `landingPages` field and `true` everywhere.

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

`landing_pages` (FORCE RLS): `id`, `tenant_id`, `product_id` (fk products, **nullable, `ON DELETE SET NULL`** — see
"Deleting the product" below),
`slug` (unique per tenant, same rules as custom pages), `draft`, `published`,
`previous`, `published_at`, `published_by`, `view_count integer default 0`,
`created_at`, `updated_at`. New small table.

`landing_page_views` (FORCE RLS): `tenant_id`, `landing_page_id` (fk cascade), `day`
(UTC date), `visitor` (SHA-256 of page, day, address and user agent — no address or
user agent is stored); primary key `(landing_page_id, day, visitor)`. It only answers
"was this visitor already counted today"; earlier days' rows for a page are deleted
as its next view is counted.

`orders.landing_page_id uuid NULL` — attribution. No tracking attribution exists on
this base (no UTM / source column), so the id is stored on the order. Added as a
nullable column with no default (a catalog-only change in Postgres, no rewrite),
**without** a foreign key, and with `SET LOCAL lock_timeout = '5s'` (0065) so the
ACCESS EXCLUSIVE lock it needs gives up instead of queueing every order read and
write behind a long transaction.

The per-page order count has a partial index, `orders_landing_page (tenant_id,
landing_page_id) WHERE landing_page_id IS NOT NULL` (0068, hand-written, also with
`lock_timeout`). **It cannot be built `CONCURRENTLY`**: `src/db/run-migrations.ts`
runs each migration inside a transaction, where `CREATE INDEX CONCURRENTLY` is not
allowed, and changing the runner is out of this feature's scope. A plain `CREATE
INDEX` holds a SHARE lock on `orders` for the length of one sequential scan: reads
continue, but new orders and status changes wait. **Deploy note: ship this
migration in a quiet window (lowest order traffic).** No existing row qualifies
(the column is new), so the index itself is empty.

**Deleting the product.** Landing pages are never cascaded away. `deleteProduct`
calls `releaseLandingPagesOfProduct` (`src/server/landing/product-removed.ts`) on its
own transaction, before the delete: each page of the product is unpublished
(`published := null`, no revert target — the product it sold is gone), detached
(`product_id := null`) and recorded as `landing.product_removed` (with what was
live). The dashboard lists it as "Needs a product — its product was deleted";
publishing, reverting or duplicating it is refused (`LandingNeedsProductError`).
Orders keep their `landing_page_id` (no foreign key there to cascade or null).
`ON DELETE SET NULL` on `landing_pages.product_id` is only the backstop (0066, with
`lock_timeout`).

**Prescription-only medicines** are never advertised on a landing page: creating,
publishing, reverting to or duplicating a page for a product with
`requires_prescription` is refused (`LandingPrescriptionProductError`); a page whose
product becomes prescription-only stops being served (live and preview → 404),
and the dashboard marks it "Not shown: prescription-only product"; the create form
does not offer such products.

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
only when that page exists in this store, is published, **and every line of the
order is that page's product** (RLS-scoped lookup in the order's transaction) —
otherwise the order is placed unattributed, never refused. The order form block's
"Button label" replaces the checkout's "Place order" text (`submitLabel`), the total
still following it.
The checkout data (branch, pricing, methods, slots, fiscal flag) is loaded by one
helper shared with `/checkout`. A store with several branches shows a branch picker
first, like the checkout.

## 6. Storefront route `/lp/[slug]`

Storefront surface only; published page of a live product → rendered; unpublished,
unknown, a product no longer published, deleted or prescription-only → 404. Preview
uses the theme customizer's preview links (noindex, no-referrer), as #238. The page
is loaded once per request (React `cache`, shared by `generateMetadata` and the
page). Stored images (gallery included) are re-checked on render (#238's rule).

**Views — no write on the request path.** The route reads the visitor (first
`X-Forwarded-For` hop, user agent) and schedules `recordLandingView` with `after()`,
so it runs once the response is sent; nothing on the page waits on it and a failure
is only logged. Not counted: previews, router prefetches (`next-router-prefetch`,
`purpose` / `sec-purpose: prefetch`), requests without a user agent, and bots, link
previews and scripted clients (crawler / `facebookexternalhit` / WhatsApp / Telegram
/ Slack / Discord / LinkedIn / … user agents). Counted once per visitor per UTC day
(`landing_page_views`). `view_count` is a counter, not an audit event (allowlisted
with that reason).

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

## 10. Merge notes for `CheckoutForm.tsx` (several open branches edit it)

- **Keep the landing page's no-cart-clear path first.** After a placed order,
  `CheckoutForm` returns through `onPlaced` *before* `clearCart()` and the redirect
  to `/order/<token>`: a landing page's one-line cart is its own, and the shopper's
  storefront cart must survive the landing-page order. The missed-orders branch adds
  its own `clearCart()` after an order; when merging, that call must stay **after**
  the `if (onPlaced) { …; return; }` block, never ahead of it.
- **InitiateCheckout on a landing page.** The tracking branch fires
  `InitiateCheckout` when the checkout mounts with a non-empty cart. A landing
  page's cart (`fixedCart`) is never empty, so that rule would fire on every view of
  the page. On a landing page it should fire on the shopper's **first interaction
  with the order form** (first change of option / quantity / a field, or the submit),
  once per page view — e.g. gate the existing effect on `!fixedCart` and fire from
  the form's first `onChange` / `onFocus` when `fixedCart` is set.
