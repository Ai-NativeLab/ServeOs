# S8 — Product feeds (plan)

Spec: `docs/moai/specs/2026-12-08-product-feeds-design.md`. Issue #240. Test-first, one commit per item.

## Item 1 — Feed generation (formats and fields)

- `src/lib/feeds/format.ts` (pure): `FeedItem` type, `renderItem(vendor, item)`, `feedHeader/feedFooter`,
  XML escaping (and stripping of characters XML 1.0 forbids), CSV quoting, price `100.00 EGP`, truncation.
- `src/server/feeds/catalog.ts`: `eligibleFeedItems(tenantId, { afterId, limit })` — one keyset batch of
  published products in active categories, expanded to variant items, with `skipped` reasons (F3, F4).
- Tests: pure format tests; a DB test with a fixture catalog (image, variants, out of stock, unpublished,
  inactive category, prescription-only, unit-priced, no image, zero price); the Meta done-when test checks every
  item against Meta's documented field set and lists every eligible product.

## Item 2 — Feed URLs, cache, streaming, route

- Migration (`npm run db:generate`, RLS blocks hand-appended): `product_feed_settings`, `product_feed_runs`,
  `product_feed_chunks`; RLS isolation test.
- `src/server/feeds/settings.ts`: `getFeedSettings`, `ensureFeedSettings`, `setFeedEnabled`, `rotateFeedKey`
  (audited) and `resolveFeedRequest(tenantId, key, vendor)` (constant-time key check).
- `src/server/feeds/generate.ts`: `regenerateFeed` (chunks + run row), `serveFeed` (fresh check, lease,
  stale-or-503), `streamFeed` (`ReadableStream` over chunks); superseded-generation cleanup.
- Route `src/app/feeds/[key]/[file]/route.ts` (store host only, 404 rules, content types, `X-Robots-Tag`).
- Audit coverage: list the new files; allowlist the anonymous cache writes with the reason.

## Item 3 — Dashboard settings

- Permission `feeds:manage` (owner, manager) + `src/app/dashboard/settings/feeds-permission.ts`; settings tab.
- Page `/dashboard/settings/feeds`: per vendor enable, URL + copy, last generation, item count, skipped list;
  Refresh now; Rotate URL with confirmation. Server actions re-check the permission.
- Tests: action/permission unit tests; Playwright spec for the screen (if the dev server and seed allow).

## Verification

`npx tsc --noEmit`, `npx eslint <paths>`, targeted vitest per item, `npm run db:check:test`; full
`npm run test` once at the end of the branch; push `feat/240-product-feeds` after each green item.
