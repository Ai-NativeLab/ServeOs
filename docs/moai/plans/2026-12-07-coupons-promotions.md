# Coupons and promotions — plan (G3, issue #225)

Spec: `docs/moai/specs/2026-12-07-coupons-promotions-design.md`. Branch
`feat/225-coupons-promotions` off `feat/260-customer-accounts`. Test-first; one commit
per numbered item. Priority if time runs short: 4 (calculation + enforcement) and 2,
then 5 (checkout), then 7 (POS).

| # | Item | Files | Tests first |
|---|---|---|---|
| 1 | Spec and plan | `docs/moai/specs/…`, `docs/moai/plans/…` | — |
| 2 | `src/server/promotions`: schema, migration (+ RLS block), CRUD service (create/update/pause/resume/delete, all audited), code normalisation, validation, `loadPromotionRules` (categories resolved to products), `lookupCoupon` | `promotions/{schema,service,errors,index}.ts`, `drizzle/0061_*`, `db/schema.ts`, `audit/coverage.ts`, `rbac/permissions.ts` | service tests, RLS isolation, audit coverage, permissions |
| 3 | Automatic offers in the pure evaluator: buy X get Y (cheapest rule), schedule windows in the tenant timezone, thresholds | `src/lib/promotions.ts` | unit tests (no DB) |
| 4 | One calculation and server enforcement: `computeCheckoutTotals` in `order-totals.ts`; `placeOrder` evaluates rules, allocates onto lines, records `order_promotions` / `order_item_promotions` / `orders.promotion_discount_amount`, claims uses atomically, per-customer limit, `expectedPromotionDiscount`, coupon refusals | `lib/order-totals.ts`, `ordering/service.ts`, `ordering/errors.ts`, `promotions/redeem.ts`, `api/orders/route.ts` | place-order promotion tests incl. a race for the last use; browser total == server total property |
| 5 | Storefront checkout: code field, per-line and total discount, localized messages, automatic offers shown, free-delivery progress bar in the cart | `checkout/*`, `_components/storefront/CartDrawer.tsx`, `lib/i18n/{en,ar}.ts`, `api-errors` | form tests, i18n parity |
| 6 | WhatsApp: automatic offers in the runner's expected total; no code entry (D5) | `whatsapp/runner.ts` | runner test |
| 7 | POS: rules + timezone in the catalog pull and cache; code entry; applied promotions on the sale event; replay till-wins with overrun/drift audits | `api/pos/v1/catalog`, `apps/pos/…`, `pos/record-sale.ts`, `pos/sync-ingest.ts` | replay tests, `pos:test`, `pos:typecheck` |
| 8 | Fiscal and refunds: promotion discounts as line discounts on ETA documents; refunds return discounted amounts | tests in `fiscal/`, `pos/` | build-document + refund tests on a promoted order |
| 9 | Dashboard: promotions pages (permission-gated), usage counts; promotions report beside "Discounts given" | `app/dashboard/promotions/*`, `analytics/service.ts`, financial page | service/report tests |
| 10 | Order records: dashboard order page shows applied promotions and per-line amounts | `dashboard/orders/[id]/page.tsx`, `ordering` read | read test |

Verification before push: `npx tsc --noEmit`, `npx eslint <touched>`, `npm run db:check:test`,
full `npm run test`, `npm run pos:typecheck`, `npm run pos:test`, Playwright checkout with a
coupon if the e2e suite runs here.
