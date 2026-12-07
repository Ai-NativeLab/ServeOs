# S8 — Product feeds (design)

Issue #240, part of #214. Branch `feat/240-product-feeds`, stacked on `feat/224-seo-basics` (slugs, canonical
URLs, `isTenantServable`, prescription rules).

## Goal

A store owner switches on a catalog feed for Meta, Google Merchant Center or TikTok, copies its URL into the
vendor's catalog manager, and the vendor fetches every eligible published product from the store's own host,
in the format the vendor documents.

Done when: a store's Meta feed carries every field Meta documents for a product (fixture test) and lists every
eligible published product.

## Vendor documentation read (2026-12-08)

| Vendor | Page | What we take from it |
|---|---|---|
| Meta | developers.facebook.com/docs/marketing-api/catalog/reference | Fields `id` (≤100), `title` (≤200), `description` (≤9,999), `availability` (`in stock`, `out of stock`, `preorder`), `condition` (`new`, `refurbished`, `used`, …), `price` (`9.99 USD`: number, space, ISO 4217, `.` decimal), `link`, `image_link` (JPEG/PNG, ≥500×500, <8 MB), `brand` (≤100), `item_group_id` for variants (≤100), `sale_price`. Formats: CSV, TSV, RSS 2.0 XML, Atom XML, Google Sheets. The page labels these nine fields as the ones to provide rather than calling them "required". |
| Meta | developers.facebook.com/docs/marketing-api/catalog/guides/metadata-tags | Meta's own RSS example declares `<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">`, i.e. the Google `g:` namespace. |
| Google | support.google.com/merchants/answer/7052112 | Required: `id` (≤50), `title` (≤150), `description` (≤5,000), `link`, `image_link`, `availability` (`in_stock`, `out_of_stock`, `preorder`, `backorder`), `price` (`15.00 USD`), `brand` for new products (≤70, never "N/A"); `condition` required only for used/refurbished; `item_group_id` for variants (≤50); `sale_price` optional, `price` stays the regular price. |
| Google | support.google.com/merchants/answer/14987622 | RSS 2.0, `.xml` file, `xmlns:g="http://base.google.com/ns/1.0"`, every attribute `g:`-prefixed (an unprefixed attribute is ignored), the file is the full product list. |
| TikTok | ads.tiktok.com/help/article/catalog-product-parameters?lang=en | Nine required columns: `sku_id`, `title`, `description`, `availability` (`in stock`, `available for order`, `preorder`, `out of stock`, `discontinued`), `condition` (`new`, `refurbished`, `used`), `price` (`9.99 USD`), `link`, `image_link` (JPG or PNG), `brand`. Optional `item_group_id`, `sale_price`, `product_type`, `google_product_category`. |
| TikTok | ads.tiktok.com/help/article?aid=10001005 | Feed files: CSV, XML (RSS), XML (Atom), ZIP, GZ; under 50 GB and 20 million products. |

**UNVERIFIED** (could not be confirmed on an official page that rendered): Meta's help-centre list that calls
fields "required" (the page did not render; we treat the developer reference's nine as required), Meta's exact
`sale_price` line, Meta file-size limits; Google's `google_product_category` optionality and the TSV 4 GB limit
(search snippet only); TikTok's maximum field lengths, TSV support, and whether TikTok reads the `g:` XML. None
of these changes what we emit: we send the nine fields to all three, cut text to the strictest documented
length, and use CSV — the format TikTok's page documents — for TikTok.

## Decisions

| # | Decision | Why |
|---|---|---|
| F1 | Formats: **Meta and Google → RSS 2.0 XML with the `g:` namespace** (`meta.xml`, `google.xml`); **TikTok → CSV** with TikTok's own column names (`tiktok.csv`). Values use each vendor's vocabulary: availability `in stock`/`out of stock` (Meta, TikTok) and `in_stock`/`out_of_stock` (Google). | The pages above. TikTok's required id column is `sku_id`, not `id`, so a Google-shaped file is not assumed to work there. |
| F2 | **One feed per vendor, in the store's default language** (`tenants.default_locale`); the item `link` is that language's canonical URL `…/p/<slug>?lang=<default>` (SEO S8), so the ad lands on the page whose text the catalog shows. A second-language feed is out of scope. | Both name columns are mandatory, so a default-language feed is always complete; two feeds per vendor double the owner's setup in each catalog manager for a gain only multi-country catalogs use (Meta's language/country feeds; out of scope). |
| F3 | Fields: `id` = product id, or variant id for a variant item; `title` (cut to 150) = name, variant items `"<product> – <variant>"`; `description` (cut to 5,000) = description, else the name (Google and TikTok require one); `availability` from stock exactly as the storefront computes it; `condition` = `new`; `price` = `<amount with 2 decimals> <tenant currency>`, the amount being what the shopper pays for one unit before delivery — VAT added when the store adds it at checkout, computed by `computeOrderTotals` (`src/lib/order-totals.ts`) with no service charge (Google: prices include VAT outside the US and Canada); `link`; `image_link`; `brand` (cut to 70) = product brand, else the store name; `product_type` = the store category name (the "product category" — Google's numeric taxonomy is not mapped, out of scope); `item_group_id` = product id on every variant item. **No `sale_price`: this base has no compare-at or sale price column**; the generator has the slot so a later price package only fills it. | Strictest documented lengths win (Google ≤150 / ≤5,000 / ≤70; ids are 36-char uuids, under Google's 50). |
| F4 | Eligibility = what the storefront serves: tenant servable, product **published** in an **active** category; out-of-stock items **are listed** with `out of stock`. **Never listed:** prescription-only medicines, items priced per unit of measure (P4: the price is per metre/kg, not an item price), items with no image, items with a zero or missing price. Every item left out for one of these reasons is recorded as *skipped* with the reason (`prescription_only`, `unit_priced`, `missing_image`, `missing_price`); unpublished items are not "skipped", they are not in the catalog. A variant product contributes one item per **active** variant; inactive variants are not listed. Branch price overrides are not applied (a feed has one price). | Prescription-only medicines are not advertised (SEO S9/S11). |
| F5 | **URL** `https://<slug>.<root>/feeds/<key>/<vendor file>`, served only on the store host (proxy `x-tenant-slug`). `<key>` = 32 random bytes, base64url (43 chars), one per store, stored in `product_feed_settings.feed_key` and shown to the owner (the dashboard must show it at any time, and it guards a read of public catalog data, not an account). Compared in constant time. Unknown store, suspended store, wrong key, disabled vendor → **404**, never a hint which part was wrong. **Rotating** issues a new key (old URLs 404 at once), audited `feeds.key_rotated`. Responses carry `X-Robots-Tag: noindex`. | Unguessable, revocable, per store. |
| F6 | **Cache and regeneration.** A feed is generated into `product_feed_chunks` (one row per batch of up to 500 items, rendered text) under a new generation id, then `product_feed_runs` (one row per store × vendor) is pointed at it with the generation time, the catalog version (`catalog_versions`, bumped by every catalog write), the item count and the skipped list. A request serves the stored generation while it is **fresh**: same catalog version **and** generated less than **one hour** ago. Otherwise the request regenerates first. Only one request regenerates at a time (a lease on the run row, 5 minutes); others serve the previous generation, or answer **503 Retry-After: 30** when there is none yet. Superseded generations are deleted 15 minutes after they are replaced, so a response already streaming one is not cut. | "Regenerated on catalog change or at most hourly." Stock moves from orders do not bump the catalog version; the hour bounds how stale availability can be. |
| F7 | **Streaming.** Generation reads the catalog in keyset batches of 500 products (by id) and writes one chunk per batch; the response is a `ReadableStream` that writes the header, then reads chunks 20 at a time in order, then the footer. Memory is bounded by one batch whatever the catalog size. | "Large catalogs are streamed." |
| F8 | **Dashboard → Settings → Product feeds** (`/dashboard/settings/feeds`), permission **`feeds:manage` (owner and manager)**: per vendor an *enabled* switch, the URL with a copy button, last generation time, item count, and skipped items with their reason (first 100 shown, total counted); a **Refresh now** button (generates immediately, so the owner sees skipped items before the vendor fetches) and **Rotate URL** (with a confirmation box). The tab is visible only with the permission. Dashboard text is English, as the rest of the merchant dashboard is today. | Managers run the catalog; feeds expose nothing that is not already on the storefront. |
| F9 | Audit: `feeds.settings_updated` (enabled vendors, metadata names only), `feeds.key_rotated`, `feeds.refreshed` (owner-triggered refresh, with counts). Generation **triggered by an anonymous fetch** writes only cache rows (chunks, run statistics) and is allowlisted in `audit/coverage.ts` with that reason — the same treatment as other anonymous capture: an anonymous fetcher must not be able to grow a store's hash-chained trail. | Coverage guardrail. |
| F10 | Tables (all `tenant_id`, FORCE RLS, isolation tests): `product_feed_settings` (tenant unique, feed_key unique, meta/google/tiktok enabled flags, key_rotated_at), `product_feed_runs` (tenant × vendor unique, generation id, catalog_version, generated_at, item_count, skipped_count, skipped jsonb, lease_until), `product_feed_chunks` (tenant, vendor, generation id, seq, body). New tables only — no rewrite or long lock of an existing table. A store that never enables a feed has no rows and sees no change. | |

## Out of scope

A second-language feed per vendor (and Meta language/country supplementary feeds); Google product taxonomy
(`google_product_category` / `fb_product_category`) mapping; `sale_price` (no sale price on this base);
`additional_image_link`, `gtin`/`mpn`; shipping and tax attributes; per-branch feeds and branch price overrides;
pushing feeds through vendor APIs (the vendor fetches the URL — we call no vendor API); a plan-level entitlement
for feeds (not asked for; would be added through `src/server/entitlements` when pricing decides).
