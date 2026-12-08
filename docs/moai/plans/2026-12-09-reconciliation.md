# Transaction reconciliation — implementation plan

> Issue #50 · branch `feat/50-reconciliation` (stacked on `feat/232-deposits-payment-rules`) · test-first, one commit per item.
> Design: `docs/ailab/specs/2026-07-24-payments-gateway-and-reconciliation-design.md`, Part B and the 2026-12-09 addendum (§B1–B8).
> Environment: `.env.test` / `.env.local` → `serveos_test_recon`. Targeted `npx vitest run <files>` while iterating; full `npm run test` once at the end.

## File map

| Path | Responsibility |
|---|---|
| `src/server/reconciliation/schema.ts` | `reconciliation_runs`, `reconciliation_exceptions`, `settlement_batches`, `settlement_lines` |
| `src/server/reconciliation/minor.ts` | exact signed numeric-string → minor units |
| `src/server/reconciliation/business-day.ts` | tenant-timezone day window, "yesterday" for a tenant |
| `src/server/reconciliation/order-tender.ts` | layer (a): load the day's facts, pure checks → exception drafts + channel/method totals |
| `src/server/reconciliation/cash-drawer.ts` | layer (b): per-shift expected (shift-math) vs counted, outside-the-till totals |
| `src/server/reconciliation/settlement.ts` | layer (c): `importSettlement`, line matching, unsettled tenders |
| `src/server/reconciliation/daily-close.ts` | `runDailyClose`, `resolveException`, `closeRun`, `verifyRunDigest`, `runScheduledDailyCloses`, reads |
| `src/server/reconciliation/index.ts` | barrel |
| `src/server/payments/gateway/{types,fake-gateway}.ts` | settlement line type, fake settlement batches |
| `src/server/analytics/service.ts` | `getReconciliationSummary` on the real columns |
| `src/app/dashboard/reconciliation/*`, `src/app/dashboard/reconciliation-permission.ts` | page, actions |
| `src/app/api/reconciliation/worker/route.ts`, `.github/workflows/reconciliation-worker.yml` | schedule |
| `drizzle/00NN_*.sql` | generated + hand-appended RLS block and the immutability trigger |

## Items (one commit each)

1. **Docs** — the addendum and this plan.
2. **Layer (a)** — tests first, worked examples: deposit paid online (gateway tender) + balance in cash at the till ties; a refund split by source (online deposit back through the gateway, balance in cash) ties; underpaid/overpaid; `paid_without_tender` on a POS sale but not on a web cash order paid by status; change mismatch; refund header ≠ tenders; over-refund per source; money left on a cancelled order; duplicate `clientPaymentId`; duplicate `processorTxnId` (null provider beside `paymob`); a flagged webhook and a succeeded attempt with no tender; timezone bucketing (23:30 Cairo). Migration for runs + exceptions with RLS block, RLS isolation test.
3. **Layer (b)** — tests first: drawer short by 20 with float, sales, pay-in, pay-out, drop and a cash refund → `cash_variance` −2000 minor; within tolerance → none; open shift → `shift_not_closed`; dashboard balance (`collected_via`) reported outside the till and absent from every drawer; POS cash tender without shift.
4. **Layer (c)** — tests first: fake gateway batch imported once; a line with a fee matches and fees sum; amount mismatch; line unknown to ServeOS; fee gap; batch net mismatch; duplicate line; tender older than the lag with no line → `unsettled_tender`, newer → awaiting; Paymob still unsupported → layer `unavailable`. Migration for settlement tables + RLS.
5. **Daily close** — tests first: a run writes exception rows and totals by channel/method; re-run supersedes and carries resolutions; resolve needs a note and is audited; close refused with open exceptions, before the day ends, or without permission; close anchors `reconciliation.day_closed` onto the chain head and `verifyRunDigest` passes, and fails after tampering; trigger refuses UPDATE of a closed run; re-run after close → correction run with reference and reason; scheduler runs yesterday once per tenant; audit coverage list.
6. **Dashboard** — page + actions (`reconciliation:manage`), nav entry, permission resolver test; `getReconciliationSummary` reads real runs (test with data).
7. **Worked-example suite** — the five worked examples of the brief end to end through `runDailyClose` (deposit online + cash at till; refund split by source; drawer short by 20; settlement line with a fee; duplicate processor id).

## Verification before each push

`npx tsc --noEmit` · `npx eslint <touched paths>` · targeted vitest · `npm run db:check:test` after migrations · `npm run pos:typecheck` + `npm run pos:test` if anything the POS imports changes. At the end: full `npm run test`.
