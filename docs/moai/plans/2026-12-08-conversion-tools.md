# Conversion tools — plan (G10, issue #237)

Spec: `docs/moai/specs/2026-12-08-conversion-tools-design.md`. Branch
`feat/237-conversion-tools` off `feat/225-coupons-promotions`. Test-first; one commit per
numbered item. Priority if time runs short: 2 and 3 (money), then the rest in order.

| # | Item | Files | Tests first |
|---|---|---|---|
| 1 | Spec and plan | `docs/moai/specs/…`, `docs/moai/plans/…` | — |
| 2 | Quantity offers: `quantity_tiers` type + `promotions.tiers` (migration), validation, tier resolution at rule load, evaluator step after buy X get Y, bundled-line flag in the evaluator, product sheet tier chips | `lib/promotion-rules.ts`, `lib/promotions.ts`, `server/promotions/{schema,service}.ts`, `drizzle/0063_*`, storefront `ProductSheet.tsx`, i18n | evaluator unit tests, service tests, placeOrder agreement, POS replay test, `pos:test` |
| 3 | Bundles: `product_bundle_components`, `order_item_bundles` (migration + RLS), `lib/bundles.ts` allocation, `placeOrder` expansion (stock, recipes, fiscal, replay), storefront/till effective price, partial refund test | `server/catalog/bundles.ts`, `ordering/service.ts`, `lib/bundles.ts`, POS cart, storefront menu loader | allocation unit tests, placeOrder tests (stock per component, fiscal lines, refund of one component), RLS isolation, POS replay test |
| 4 | Cross-sell: `product_related`, often-bought-together query, product sheet + cart suggestions, `conversion_events`, post-purchase linked order (`order_links`) | `server/conversion/*`, storefront, `order/[token]` | service tests, placement test |
| 5 | Exit / idle offer: settings + storefront component, i18n | `server/conversion/settings.ts`, `checkout/` | settings validation tests, component logic tests |
| 6 | Honest urgency: low-stock badge, countdown, recent-orders endpoint (no PII) | `server/conversion/urgency.ts`, storefront | service tests incl. payload has no customer field |
| 7 | Dashboard pages (permission-gated, audited) and uptake report | `app/dashboard/promotions/*`, `server/conversion/report.ts` | service tests, audit coverage |

Verification before each push: `npx tsc --noEmit`, `npx eslint <touched>`, targeted
`npx vitest run`, `npm run db:check:test` when a migration changed; `npm run pos:typecheck`
and `npm run pos:test` for items 2 and 3; full `npm run test` at the end, Playwright for a
quantity offer and a bundle if the e2e suite can seed here.
