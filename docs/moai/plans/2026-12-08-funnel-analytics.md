# G14 — Funnel analytics (plan)

Spec: `docs/moai/specs/2026-12-08-funnel-analytics-design.md`. Issue #241. Test-first, one commit per item.

## Item 4 — Recording

- Migration: `funnel_events`, `funnel_daily`, `funnel_product_daily` (FORCE RLS, isolation test).
- `src/server/funnel/record.ts`: `recordBeaconEvent` (validation, visit-per-session, per-visitor limit),
  `recordOrderFunnelEvent(tx, …)` for placeOrder / transitionStatus.
- `src/lib/funnel/beacon.ts` (browser): payload builder + `sendFunnelBeacon`; hook in `emitStorefrontEvent`;
  `FunnelBeacon` component (visit per navigation) mounted with `AttributionCapture`.
- Route `POST /api/funnel` (Origin, size, cookies, in-process per-address limiter, session cookie).
- Order route passes the session id; `placeOrder` and `transitionStatus` record order events (web only).
- `src/server/funnel/retention.ts`: rollup of closed days + 90-day purge (audited summary) on the daily worker.
- Audit coverage entries.

## Item 5 — Reports

- `src/server/funnel/reports.ts`: `getFunnelReport(tenantId, range)` → daily rows, totals, per product,
  delivered share, net revenue, source report; range parsing in the tenant time zone.
- Page `/dashboard/analytics/funnel` + nav tab; Playwright for the screen.

## Item 6 — A/B testing

- Deferred to S4 (no landing pages on this base); recorded in the spec (A11). No code.

## Verification

Targeted vitest per item; `npx tsc --noEmit`; eslint on touched paths; `npm run db:check:test`; full
`npm run test` once at the end; Playwright for the funnel screen; `npx next build` once.
