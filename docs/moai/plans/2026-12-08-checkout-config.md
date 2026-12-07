# Checkout configuration — plan (G4, issue #226)

Spec: `docs/moai/specs/2026-12-08-checkout-config-design.md`. Branch
`feat/226-checkout-config`, stacked on `feat/225-coupons-promotions`. Test-first; one
commit per item; push after each item whose tests pass.

## Item 1 — field registry and settings page

- [x] `src/lib/checkout-fields.ts`: keys, defaults, limits, `resolveCheckoutFields`,
      `validateCheckoutAnswers` — unit tests first (defaults, locked name/phone, SA-only
      national address, custom labels, required, lengths, phone2/email/national address shapes).
- [x] `src/server/checkout-config/schema.ts` (`checkout_fields`), `npm run db:generate`,
      hand-appended RLS block, `db:migrate:test`, RLS isolation test.
- [x] Service `getCheckoutFields`, `saveCheckoutField`, `moveCheckoutField` (audited;
      file added to `AUDITED_SERVICE_FILES`); service tests incl. audit rows and refusals.
- [x] `/dashboard/settings/checkout` page + actions (`fulfillment:manage`), settings tab.

## Item 2 — the checkout renders and the server enforces

- [x] `orders.checkout_answers` column (+ migration); `placeOrder` stores `checkoutAnswers`.
- [x] `/api/orders` validates `checkoutFields` against the registry; 422
      `checkout_field_required` / `checkout_field_invalid` (`CheckoutFieldError`), worded
      in the request's language. Route tests.
- [x] `CheckoutForm` renders the active fields in order with the store's labels, in both
      languages; dictionary keys for built-in labels; parity test.
- [x] Dashboard order page shows "Checkout details".

## Item 3 — governorate, then area

- [x] `delivery_governorates` table + `delivery_areas.governorate_id` (+ migration, RLS, isolation test).
- [x] Default lists (EG 27 governorates, SA 13 regions); `importDefaultAreas` (audited);
      `listGovernorates`; `updateDeliveryArea` accepts `governorateId`.
- [x] `/api/delivery-areas` returns governorates; checkout picks governorate then area.
- [x] Settings → Fulfillment: import form and inline area editing.

## Finish

- [x] `npx tsc --noEmit`, eslint on touched paths, `npm run db:check:test`, full `npm run test`.
- [x] Playwright for the new flow: `tests/e2e/checkout-config.spec.ts` (seeded locally).
