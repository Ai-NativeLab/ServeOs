# Missed orders — plan (G5, issue #228)

Spec: `docs/moai/specs/2026-12-08-missed-orders-design.md`. Branch
`feat/228-missed-orders`, stacked on `feat/226-checkout-config`. Test-first; one commit
per item; push after each item whose tests pass.

## Item 1 — the table

- [x] `src/server/missed-orders/schema.ts` (`missed_orders`, status/reason enums, partial
      unique open-per-phone-per-day index), `db:generate`, hand-appended RLS, isolation test.

## Item 2 — capture

- [x] `captureMissedOrder` (phone rule, upsert into the day's open record, ledger kind
      `missed_order_capture`, `missed_order.captured` audit on insert); `resolveOnPlacement`.
- [x] `/api/orders`: capture on refusal; resolve on success (session id, restore id).
- [x] `/api/missed-orders` POST (form refusal, debounced abandonment, `sendBeacon`).
- [x] Checkout: session id, debounced snapshot, pagehide beacon, notice in both languages,
      WhatsApp consent box when the store has a linked number.

## Item 3 — dashboard

- [x] `listMissedOrders` (search, status, reason, dates, paging), `dismissMissedOrder`,
      `convertMissedOrder` (through `placeOrder`, adjustments), all audited.
- [x] `/dashboard/missed-orders` list and `/dashboard/missed-orders/[id]` review/convert
      (`customers:manage`); link from Orders.

## Item 4 — follow-up

- [x] `FollowUpSender`, `notConnectedSender`, `drainMissedOrderFollowUps`; delay setting
      (default 30) on Settings → Checkout; restore token and `/checkout/restore` page.

## Item 5 — funnel

- [x] `missedOrderFunnel` + Home card.

## Item 6 — retention

- [x] `purgeMissedOrders` (30 days, not converted), on the notifications worker tick.

## Finish

- [x] tsc, eslint, `db:check:test`, full `npm run test`; Playwright: `tests/e2e/missed-orders.spec.ts`.
