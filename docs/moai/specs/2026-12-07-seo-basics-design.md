# G2 — Search engine basics (design)

Issue #224, part of #214. Branch `feat/224-seo-basics`, stacked on `feat/223-tracking-attribution`.

## Goal

Every published product and category has a real, stable URL on the store's host, with its own title,
description, canonical, social cards and structured data; each store serves its own `sitemap.xml` and
`robots.txt`; both languages are reachable by a crawler.

Done when: a product URL shared in chat previews with its image and price, and the sitemap lists every
published product.

## Decisions

| # | Decision | Why |
|---|---|---|
| S1 | URLs: product `/p/<slug>`, category `/c/<slug>` on the store host. Slugs are lower-case ASCII `[a-z0-9-]`, at most 80 characters, unique per tenant **per kind** (a product and a category may share one). | Short, readable in a chat preview, and independent of the language (one URL per item, see S8). |
| S2 | A slug is generated once, at creation, from the English name; if that has no Latin letters, from the Arabic name **transliterated** (a fixed letter table: ب→b, ت→t, ث→th, ج→g (Egyptian), ح→h, خ→kh, ش→sh, ع/ء dropped, ة→a, ى→a …, Arabic-Indic digits → 0-9); failing both, `item-<8 hex of id>`. Collisions get `-2`, `-3`, …. **Renaming does not change the slug** (stable links); the merchant can edit it in the dashboard. | Shared links must not break when a typo is fixed. |
| S3 | Every slug a row has had stays in `catalog_slug_redirects` (tenant, kind, old slug → id). Visiting an old slug answers **308** to the current one. A new item may not take a slug another live item uses; it MAY take a retired one (the redirect row is then removed). | Old links keep working; slugs are reusable once freed. |
| S4 | Existing rows are backfilled in the migration from `name_en` (SQL slugify; `item-<id>` fallback; duplicates suffixed with id hex). Products and categories are FORCE RLS, so the backfill lifts FORCE for the two `UPDATE`s inside the migration's transaction and restores it. A `BEFORE INSERT` trigger gives a slug to any row inserted without one (seed scripts, tests); the catalog service always passes its own transliterated slug. | No lazy writes in read paths; every insert path covered. |
| S5 | `/?product=<id>` (old deep links, and the branch picker's own hand-off) answers **308** to `/p/<slug>` keeping `branch`. | One URL per product. |
| S6 | The product page renders the storefront filtered to the product's category with the product sheet open; the category page renders the storefront filtered to that category. Both server-rendered, so a crawler sees the item. | Reuses the existing templates; no second product UI to maintain. |
| S7 | Metadata: title `<item> · <store>`, description from the item description (or a generated "<name> — <price> at <store>"), canonical, OpenGraph (`og:type` `website`, image = product/category image when it is on our own storage, else the store logo rule) and Twitter `summary_large_image` with an image, `summary` without. Merchant overrides: `seo_title_en/ar`, `seo_description_en/ar` on products and categories (max 70 / 160 characters), edited in the dashboard. Product pages also carry `product:price:amount` / `product:price:currency` OpenGraph tags so chat unfurlers show the price. | Done-when; the only image domain allowed into previews is our storage, as the store logo already is. |
| S8 | Language: the URL does not carry the language. A crawler reaches each language through `?lang=ar` / `?lang=en`: the proxy honours it for that request (over the cookie and the store default); it is written as the language cookie only when the shopper has none yet. `hreflang` on every storefront page: `ar` → `?lang=ar`, `en` → `?lang=en`, `x-default` → the bare URL (cookie / store default). Canonical = the URL with the language actually rendered. The sitemap lists each URL with both alternates. | Consistent with today's cookie → store-default resolution; no URL migration. |
| S9 | `sitemap.xml` per store host: home, every active category with at least one published product, every published product, only when the tenant is live (`isTenantServable`); no `lastModified` (catalog rows carry no update time). Capped at 50,000 URLs (the protocol limit); a larger catalog lists the first 50,000 by sort order and the cap is logged — splitting into an index is out of scope (no store is near it). | Done-when; protocol limit. |
| S10 | `robots.txt` per host: storefront → allow `/`, disallow `/checkout`, `/order/`, `/account`, `/api/`; `Sitemap:` line. Dashboard and admin hosts → disallow everything. Marketing host → allow all (unchanged behaviour). Those storefront pages, and every dashboard/admin page, also send `noindex` (`robots` metadata), since robots.txt alone does not keep a linked URL out of the index. | |
| S11 | JSON-LD: `Product` with `offers` (`price`, `priceCurrency`, `availability` InStock/OutOfStock from stock tracking, `url`), image, description, brand, sku; store home: `Restaurant` for the restaurant vertical, else `Store` (a LocalBusiness), with the first branch's address, opening hours (`openingHoursSpecification` from branch hours) and, for restaurants, `hasMenu` = the store URL; `BreadcrumbList` on product and category pages. Serialised with `<`, `>`, `&`, U+2028 and U+2029 escaped as `\uXXXX`, so tenant text cannot close the script element. | Next's JSON-LD guide (escape `<`); schema.org types. |

## Out of scope

Sitemap index for > 50,000 URLs; per-language URLs (`/ar/...`); image sitemaps; marketing-site sitemap;
custom domains in canonical URLs (the store host is used; `custom_domain` is not routed today).
