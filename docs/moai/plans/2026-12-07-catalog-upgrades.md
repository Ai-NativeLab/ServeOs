# Catalog upgrades (G9, #230) — implementation plan

Spec: `docs/moai/specs/2026-12-07-catalog-upgrades-design.md`.
Test-first per item; one commit per item; push after each green item to
`feat/230-catalog-upgrades`. Test DB `serveos_test_catalog`.

Per item, before push: `npx tsc --noEmit`, `npx eslint <touched>`, targeted
`npx vitest run …`, `npm run db:check:test` when a migration was added. POS
suite (`pos:typecheck`, `pos:test`) when a file the POS imports changes
(`src/lib/order-totals.ts`, catalog menu shape).

## Item 1 — spec and plan
- [x] Spec + this plan committed before code.

## Item 2 — several images per product
- [x] Test: `catalog/images.test.ts` — add/remove/reorder/primary, mirror of
      `products.image_url`, cap of 8, http(s) only, audit event per mutation,
      `createProduct`/`updateProduct` imageUrl semantics, menu `images`.
- [x] Test: RLS isolation for `product_images`; migration backfill block.
- [x] Schema + `db:generate` + hand-appended RLS + backfill `DO` block.
- [x] `images.ts`, exports in `catalog/index.ts`, coverage list.
- [x] Dashboard `ProductImagesManager` (upload via `/api/media-upload`,
      reorder, make primary, remove) on the product page.
- [x] Storefront `ProductGallery` in both sheets; i18n keys (en/ar).

## Item 3 — archive
- [x] Tests: archive hides from menu/POS catalog/placeOrder/WhatsApp reorder;
      history intact; restore → draft; quota counts live only; hard delete
      only for never-sold; publish of archived refused; audit events.
- [x] Migration: `products.archived_at`.
- [x] Service + actions; product page "Archive"; `/dashboard/menu/archived`.

## Item 4 — bulk edit
- [x] Unit test `applyPriceChange` (set/percent/amount, rounding, < 0.01).
- [x] Service tests: preview, apply, one event per product, version guard,
      errors block apply, branch availability keeps override.
- [x] `catalog/bulk.ts`; `/dashboard/menu/bulk` client page.

## Item 5 — CSV import/export
- [x] Unit tests: CSV parse/serialise, BOM, quoting, formula guard and
      round-trip, Arabic-Indic digits.
- [x] Service tests: export rows (variants, stock, archived excluded), import
      preview errors per row, create/update by SKU, all-or-nothing, row cap,
      quota, restaurant variant columns refused, version guard.
- [x] `catalog/csv.ts`, `catalog/import-export.ts`; export route; import page.

## Item 6 — reviews
- [x] Tests: eligibility (completed only, line belongs to order), one per
      line, sanitising, first name only, rate limit, moderation + audit,
      averages from approved only, RLS isolation.
- [x] `src/server/reviews/` schema/service/index; migration + RLS.
- [x] Order page review form; product sheet ratings + reviews; dashboard
      `/dashboard/menu/reviews` (linked from the catalog tools row, not the
      sidebar); i18n.

## Item 7 — back in stock
- [x] Tests: request (verified account email, guest email, limits, dedupe,
      in-stock refused, opt-out silent), sweep sends one outbox email and
      closes, unsubscribe cancels + opts out, demand counts, RLS isolation,
      worker renders the trusted template.
- [x] `src/server/stock-alerts/`; migration + RLS; outbox template; cron tick;
      triggers after dashboard stock edits/bulk/import.
- [x] Sheet form; unsubscribe page; `/dashboard/menu/demand`; i18n.

## Finish
- [x] Full `npm run test`; Playwright for new flows (`tests/e2e/catalog-upgrades.spec.ts`).
- [x] Docs: `docs/requirements/functional.md`, `CONTEXT.md` glossary entries.
