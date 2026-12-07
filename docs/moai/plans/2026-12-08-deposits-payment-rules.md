# Deposits and payment rules — implementation plan

> Issue #232 · branch `feat/232-deposits-payment-rules` (stacked on `feat/49-payment-gateway`) · test-first, one commit per item.
> Design: `docs/moai/specs/2026-12-08-deposits-payment-rules-design.md`.
> Environment: `.env.test` / `.env.local` → `serveos_test_deposits`. Targeted `npx vitest run <files>` while iterating; full `npm run test` once at the end.

## File map

| Path | Responsibility |
|---|---|
| `src/lib/deposit.ts` | `computeDeposit` (whole units, half up, integer minor math), `depositApplies` |
| `src/lib/order-totals.ts` | `computePaymentAdjustment`, `computeCheckoutTotals` (wraps `computeOrderTotals`) |
| `src/server/payments/deposits/schema.ts` | `deposit_policies`, `payment_method_rules` |
| `src/server/payments/deposits/policy.ts` | read/save policy and method rules (audited) |
| `src/server/payments/deposits/balance.ts` | balance due, record balance (audited), cash-to-collect hook, fiscal after full payment |
| `src/server/payments/deposits/index.ts` | barrel |
| `src/server/ordering/service.ts` | `placeOrder` deposit + method rule; gates; confirm/cancel changes |
| `src/server/payments/gateway/{checkout,webhook,refunds}.ts` | charge/verify the deposit; partially_paid; split refunds |
| `src/server/pos/{record-sale,refund}.ts` | addTender guard; non-gateway ceiling option |
| `src/server/fiscal/{finalize,build-document,schema,config-service}.ts` | sweep skips partially-paid deposit orders; payment fee line |
| `src/app/dashboard/settings/deposits/*` | settings page (payments:manage) |
| `src/app/checkout/*`, `src/app/order/[token]/*` | deposit + balance + method rule display |
| `src/app/dashboard/orders/[id]/*`, `src/app/api/pos/v1/orders/list`, `apps/pos/src/screens/OrdersQueue.tsx` | balance due, record/collect balance |
| `drizzle/00NN_*.sql` | generated + hand-appended RLS block |

## Items (one commit each)

1. **Docs** — the design and this plan.
2. **Deposit rules** — tests first: `computeDeposit` (20% of 1234.56 → 247.00; half-up; 0 or ≥ total → none; string/minor exactness); `depositApplies` (disabled, below min, fulfilment type, channel). Schema + migration + RLS block + isolation test; `saveDepositPolicy` validation (1–99, min ≥ 0, a fulfilment type) and audit; settings page; audit coverage list.
3. **Checkout** — tests first: placeOrder stores `deposit_amount` only when the policy applies; cash refused; store without a policy unchanged; gateway start charges the deposit; webhook pays the deposit → `partially_paid` + one tender; deposit amount mismatch flagged; offline confirm → tender + `partially_paid`; checkout form + order page strings (parity test).
4. **Fulfilment** — tests first: balance due; `completed` refused while balance due; record balance (amount server-side, tender, paid, audit, idempotent, refuses non-deposit/unconfirmed); markPaid refused on deposit orders; addTender refuses unconfirmed deposit; fiscal sweep skips `partially_paid` deposit orders and the receipt is enqueued at full payment; POS list carries `balanceDue`; dashboard + POS UI.
5. **Cancellation/refunds** — tests first: gateway deposit cancel → automatic gateway refund of the deposit; offline deposit cancel → alert + audit, manual refund recordable on the cancelled order up to the deposit; shopper self-cancel refused after confirmation; after full payment card refund bounded by the deposit, cash refund bounded by the balance, mixed refused; non-deposit refunds unchanged.
6. **Method rules** — tests first: `computeCheckoutTotals` placement (discount before VAT, fee after VAT, percent base, caps, no rule = `computeOrderTotals`); placeOrder stores fee/discount for web only; deposit computed on the adjusted total; rules CRUD audited; fiscal fee line + `vatMode` identity; checkout recomputes on method change.

## Verification before each push

`npx tsc --noEmit` · `npx eslint <touched paths>` · targeted vitest · `npm run db:check:test` after migrations · `npm run pos:typecheck` + `npm run pos:test` when POS-imported code changes. At the end: full `npm run test`, Playwright deposit checkout through the fake gateway if a port is free.
