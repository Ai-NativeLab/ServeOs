# Online Store Vertical (S1) Implementation Plan

**Goal:** a seller with no premises registers as an online store, publishes a product,
and receives an order shipped to an address — no branch or opening-hours settings.

**Spec:** `docs/moai/specs/2026-12-08-online-store-vertical-design.md` (read first).

**Branch:** `feat/233-online-store-vertical`, off `feat/260-customer-accounts`
(the Arabic/English storefront stack). Test-first; one commit per task; push after
each task whose tests pass.

## Task 1 — Spec and plan
- [ ] This file and the spec.

## Task 2 — Registry
- [ ] `types.ts`: `online_store` in `VERTICAL_IDS`; capabilities `shipping`,
  `landingPages`, `orderProtection`, `premises`; template `"store"`.
- [ ] `registry.ts`: values per spec D1 for all five verticals; `online_store`
  descriptor (terminology D2, accent `#7C5CFF`).
- [ ] `tenancy/schema.ts`: `vertical` enum gains `online_store`; migration via
  `npm run db:generate` (an `ADD VALUE`, lifted out by the runner); test that the
  enum equals `VERTICAL_IDS`.
- [ ] Compile-forced call sites: register labels; demo and marketing keep their own
  four-trade list (`DEMO_TRADES`) because no demo tenant or screenshots exist.
- Tests: `registry.test.ts` (new capability keys asserted for every vertical,
  `online_store` block), accent contract, enum parity.

## Task 3 — Onboarding
- [ ] `registerTenant`: implicit branch when `premises` is off, audited.
- [ ] Register picker "Online store" card.
- [ ] `onboardingSteps({ premises, shippingZoneCount })`: products → shipping zone →
  live when `premises` is off; unchanged otherwise.
- [ ] Dashboard: Branches nav hidden and ordering settings reduced to VAT + pause
  when `premises` is off.
- Tests: onboarding service (implicit branch, none for the four), checklist, nav.

## Task 4 — Fulfilment by shipping
- [ ] `src/server/shipping/` (schema, service, errors, index): zones CRUD with
  validation, overlap rule, capability gate, audit; `listActiveShippingZones`.
- [ ] Migration: `shipping_zones` + hand-appended RLS block; `fulfillment_type`
  gains `shipping`; order snapshot columns. `npm run db:migrate:test`,
  `npm run db:check:test`.
- [ ] `computeShippingFee` in `src/lib/order-totals.ts`.
- [ ] `placeOrder`: `shipping` branch per spec D4; web pickup/delivery refused when
  `premises` is off. State machine: `ready → out_for_delivery` for shipping.
- [ ] `/api/orders`: allowlisted `shippingZoneId` and `shippingAddress`.
- [ ] Dashboard `/dashboard/settings/shipping` (tab gated by capability +
  `fulfillment:manage`), add/edit/delete/activate.
- [ ] Order display: dashboard order table/detail, shopper order page, account list,
  WhatsApp message — "Shipping"/"Shipped".
- [ ] Audit coverage list gains `src/server/shipping/service.ts`.
- Tests: zones service + RLS isolation, place-order shipping cases, totals,
  state machine, route allowlist. Existing ordering tests unchanged.

## Task 5 — Storefront template `store`
- [ ] `OnlineStoreStorefront` from the shop template; page template map.
- [ ] Checkout: fulfilment options from capability + zones; shipping address form,
  zone fee / free / estimate; i18n keys in `en.ts` and `ar.ts`.
- Tests: template renders in both languages; checkout options helper; dictionary
  parity.

## Task 6 — Marketing trade
- [ ] `trades/online_store.ts` (ar + en), wired into `TRADE_CONTENT` and the switcher;
  claims only what S1 ships.
- Tests: trade content parity (existing test covers every registered trade).

## Finish
- [ ] `npx tsc --noEmit`, `npx eslint <touched>`, full `npm run test`,
  `npm run db:check:test`; Playwright for register → zone → product → shipped order
  if the e2e environment runs.
