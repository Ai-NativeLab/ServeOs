# Missed orders — plan (G5, issue #228)

Spec: `docs/moai/specs/2026-12-08-missed-orders-design.md`. Branch
`feat/228-missed-orders`, stacked on `feat/226-checkout-config`. Test-first; one commit
per item; push after each item whose tests pass.

## Item 1 — the table

- [ ] `src/server/missed-orders/schema.ts` (`missed_orders`, status/reason enums, partial
      unique open-per-phone-per-day index), `db:generate`, hand-appended RLS, isolation test.

## Item 2 — capture

- [ ] `captureMissedOrder` (phone rule, upsert into the day's open record, ledger kind
      `missed_order_capture`, `missed_order.captured` audit on insert); `resolveOnPlacement`.
- [ ] `/api/orders`: capture on refusal; resolve on success (session id, restore id).
- [ ] `/api/missed-orders` POST (form refusal, debounced abandonment, `sendBeacon`).
- [ ] Checkout: session id, debounced snapshot, pagehide beacon, notice in both languages,
      WhatsApp consent box when the store has a linked number.

## Item 3 — dashboard

- [ ] `listMissedOrders` (search, status, reason, dates, paging), `dismissMissedOrder`,
      `convertMissedOrder` (through `placeOrder`, adjustments), all audited.
- [ ] `/dashboard/missed-orders` list and `/dashboard/missed-orders/[id]` review/convert
      (`customers:manage`); link from Orders.

## Item 4 — follow-up

- [ ] `FollowUpSender`, `notConnectedSender`, `drainMissedOrderFollowUps`; delay setting
      (default 30) on Settings → Checkout; restore token and `/checkout/restore` page.

## Item 5 — funnel

- [ ] `missedOrderFunnel` + Home card.

## Item 6 — retention

- [ ] `purgeMissedOrders` (30 days, not converted), on the notifications worker tick.

## Finish

- [ ] tsc, eslint, `db:check:test`, full `npm run test`, Playwright if seedable.
