# Shipping and Couriers (S6) — Plan

Spec: `docs/moai/specs/2026-12-08-shipping-couriers-design.md` · Issue #235 ·
Branch `feat/235-shipping-couriers` off `feat/233-online-store-vertical`.

Test-first; one commit per item; push after each item whose tests pass.
Order of delivery if time runs short: 2 → 3 → 4 → (Bosta in 2) → 7 → 5 → 6 → 8.

| # | Item | Files | Tests first |
|---|---|---|---|
| 1 | Spec + plan | `docs/moai/specs/…-design.md`, this file | — |
| 2 | `CourierProvider`, transport, `FakeCourier`, `BostaCourier`, `JntCourier`; credential crypto; `courier_accounts` + webhook routing table; connect/test/disconnect service; owner settings page | `src/server/shipping/couriers/*`, `src/app/dashboard/settings/couriers/*`, migration, `rbac/permissions.ts`, `audit/coverage.ts` | crypto round-trip/tamper/AAD; provider request shapes on a recording transport; mappings; J&T doc signing example; connect/test/disconnect + audit + RLS |
| 3 | `shipments`, `shipment_events` tables | `src/server/shipping/couriers/schema.ts`, migration | RLS isolation, unique active shipment, dedupe index |
| 4 | Order states + mapping + notifications | `ordering/schema.ts`, `state-machine.ts`, `service.ts` (transition guard, markPaid), `lib/order-status.ts`, `lib/fulfillment.ts`, POS queue labels, i18n, WhatsApp copy | state machine (old cases untouched), apply-milestone service |
| 5 | Send to courier (single + bulk), label route | `couriers/send.ts`, dashboard order page card, orders list multi-select, label route | send refusals, COD from server total, bulk independence, audit |
| 6 | Webhook route per courier + polling worker | `src/app/api/couriers/[courier]/webhook/[endpointKey]/route.ts`, `couriers/sync.ts`, `src/app/api/couriers/worker/route.ts`, `.github/workflows/courier-worker.yml` | verify/401, tenant from endpoint, idempotent, out-of-order, unknown raw, poll |
| 7 | Returns | `couriers/returns.ts`, `analytics/service.ts`, `pos/refund.ts` (returned-order ceiling), order page refund-owed | stock back, COD unpaid, markPaid refused, revenue excludes, no fiscal doc for unpaid, prepaid refund enqueues return_receipt |
| 8 | Customer order page tracking | `src/app/order/[token]/page.tsx`, i18n | view model + parity |

Verification before each push: `npx tsc --noEmit`, `npx eslint <touched>`,
targeted `npx vitest run <files>`; migrations via `npm run db:generate`,
hand-appended RLS blocks, `npm run db:migrate:test`, `npm run db:check:test`.
At the end: `npm run test`, `npm run pos:typecheck`, `npm run pos:test`,
Playwright courier spec if the e2e environment runs.
