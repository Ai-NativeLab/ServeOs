# G2 — Search engine basics (plan)

Spec: `docs/moai/specs/2026-12-07-seo-basics-design.md`. Issue #224. One commit per item, test first.

1. **Slugs and real URLs.** `src/server/seo/slug.ts` (slugify + Arabic transliteration, pure), `slug` columns on
   `products` and `categories` (unique per tenant), `catalog_slug_redirects` (+RLS), migration backfill;
   catalog create assigns a slug, update keeps it, `setProductSlug` / `setCategorySlug` (audited) record the old
   one; dashboard slug fields; `/p/[slug]` and `/c/[slug]` storefront pages (308 from old slugs); `/?product=`
   308 to the product URL. Tests: transliteration, uniqueness, stability on rename, redirects, RLS.
2. **Metadata.** `src/server/seo/metadata.ts` builds product/category/home metadata (title, description,
   canonical, OpenGraph + price tags, Twitter); `seo_*` override columns and dashboard fields. Tests: overrides
   win, image only from own storage, card type, lengths.
3. **Sitemap and robots.** `src/app/sitemap.ts`, `src/app/robots.ts` per host; `noindex` on checkout, order,
   account, dashboard and admin. Tests: only published items of a live tenant, cap, disallow list per surface.
4. **JSON-LD.** `src/server/seo/json-ld.ts` (Product + Offer, Restaurant/Store, BreadcrumbList) and a safe
   serialiser. Tests: shapes, availability, escaping of `</script>` and U+2028.
5. **hreflang.** `?lang=` honoured by the proxy; alternates on every storefront page and in the sitemap.
   Tests: proxy precedence, cookie written only for a first visit, alternates.
6. **Done-when + e2e.** A product URL's HTML carries `og:image`, `og:title` with the price tags; the sitemap
   lists every published product.
