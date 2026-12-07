# Payment Gateway (Paymob) Implementation Plan

> Issue #49 · branch `feat/49-payment-gateway` (stacked on `feat/260-customer-accounts`) · test-first, one commit per task.

**Goal:** Shoppers pay online by card or mobile wallet through the merchant's own Paymob account; the verified webhook — never the browser — marks the order paid; unpaid orders expire and release stock; refunds of online payments go back through Paymob.

**Read first:** the 2026-12-07 addendum at the end of `docs/ailab/specs/2026-07-24-payments-gateway-and-reconciliation-design.md`. Every rule below is justified there, with the Paymob page it came from or an UNVERIFIED tag.

**Environment:** `.env.test` / `.env.local` point at `serveos_test_gateway`. Targeted `npx vitest run <files>` while iterating; full `npm run test` once at the end.

## File map

| Path | Responsibility |
|---|---|
| `src/server/payments/gateway/types.ts` | `PaymentGateway` interface, inputs/results, `GatewayProvider` |
| `src/server/payments/gateway/transport.ts` | `GatewayTransport` + `fetchTransport` (timeout) |
| `src/server/payments/gateway/minor-units.ts` | numeric string ↔ integer minor units, no floats |
| `src/server/payments/gateway/paymob-hmac.ts` | documented HMAC string + constant-time verify |
| `src/server/payments/gateway/paymob.ts` | `PaymobGateway` |
| `src/server/payments/gateway/fake-gateway.ts` | `FakeGateway` (+ webhook signer) |
| `src/server/payments/gateway/credentials.ts` | AES-256-GCM seal/open bound to tenant |
| `src/server/payments/gateway/schema.ts` | configs, accounts, attempts, events, refund attempts |
| `src/server/payments/gateway/registry.ts` | config → gateway instance; test override |
| `src/server/payments/gateway/config.ts` | connect / test / disconnect / window (audited) |
| `src/server/payments/gateway/checkout.ts` | start + retry payment for an order |
| `src/server/payments/gateway/webhook.ts` | ingest → verify → dedupe → apply |
| `src/server/payments/gateway/expiry.ts` | expire overdue unpaid orders |
| `src/server/payments/gateway/refunds.ts` | `refundOrder` (gateway or plain `issueRefund`), void |
| `src/server/payments/gateway/index.ts` | barrel |
| `src/app/api/payments/webhook/paymob/route.ts` | webhook route |
| `src/app/api/orders/[token]/pay/route.ts` | retry payment |
| `src/app/api/payments/worker/route.ts` | cron-secret expiry sweep |
| `src/app/dashboard/settings/payment-gateway/*` | connect/test/disconnect UI (owner) |
| `src/app/checkout/*`, `src/app/order/[token]/*`, `src/app/api/orders/*` | checkout + order page |
| `src/lib/i18n/{en,ar}.ts` | strings, both languages |
| `drizzle/00NN_*.sql` | generated migration + hand-appended RLS block |

## Tasks (one commit each)

1. **Docs** — addendum + this plan. *(commit before code)*
2. **Gateway core** — tests first for: minor-unit conversion (exact, rejects >2 dp / NaN / negatives); HMAC string equals the docs page's worked example byte for byte; verify accepts a correct signature, rejects tampered field / wrong secret / wrong length / non-hex; `PaymobGateway` request shapes (path, `Token` header, cents, integration ids, billing data, special_reference, notification/redirection URLs) against a fake transport; checkout URL host; refund/void/capture → succeeded / declined (4xx or `success:false`) / unknown (timeout, 5xx, bad JSON); `testConnection` uses `api/auth/tokens` and returns `profile.id`; `fetchSettlement` throws unsupported; `FakeGateway` honours the same contract. Errors never contain a key.
3. **Data model** — schema + `npm run db:generate` + RLS block appended for the four tenant tables (not `payment_gateway_accounts`, which is control-plane like `whatsapp_accounts`); enum extensions; `order_payments` columns + nullable `taken_by_user_id`; `orders.payment_due_at`; `refund_payments` gateway columns. RLS isolation test for every new tenant table (mine/theirs/bare). `db:migrate:test`, `db:check:test`.
4. **Dashboard connect** — `payments:manage` (owner only) + `credentials.ts` seal/open tests (round trip, wrong tenant AAD fails, tamper fails, missing key refuses); `connectGateway` (test connection through transport → learns merchant account id → refuses an account already connected elsewhere → seals → upserts config + account row → audit `payment_gateway.connected` with no secret in metadata); `testGatewayConnection`, `disconnectGateway` (disables, removes routing row, audit), `setPaymentWindow`. Settings page shows mode, account id, webhook URL, status; never a secret. Audit-coverage list updated.
5. **Checkout** — `placeOrder` accepts `card`/`wallet` only when the tenant has an enabled gateway with that method's integration id (else `PaymentMethodNotEnabledError`), sets `payment_due_at`, skips the offline-proof branch; route starts the payment after commit and returns `payment.checkoutUrl` (or `payment.error`) beside the existing result; amount from `orders.total`. `transitionStatus` refuses everything but cancel/reject while a card/wallet order is unpaid. Checkout form offers Card / Wallet when enabled, asks for email, redirects. Order page shows awaiting / paid / failed / expired; strings in both languages. Tenants without a gateway: identical behaviour (existing tests unchanged).
6. **Webhook** — `ingestPaymobWebhook` + route, tests for: valid success marks paid + writes one `order_payments` row + audit + realtime publish; duplicate delivery (sequential and concurrent) writes one tender; declined after success does not unpay; success after declined pays; amount/currency mismatch flagged; paid-after-cancel flagged; second successful transaction flagged; test-on-live flagged; unknown order flagged; bad signature 401 and not acted on; unknown account ignored; oversize/garbage 400 before any DB read; paid order is eligible for `reconcileMissingReceipts`, an unpaid one is not.
7. **Expiry + retry** — `expireOverdueGatewayOrders` (per tenant and sweep across tenants) cancels with `payment_expired`, reverses stock, expires attempts, audits; also run lazily on the order status read and before a new web order for the tenant; cron route behind `CRON_SECRET`. Retry route: only while unpaid and before expiry, max 5 attempts, new intention each time. Order page "Pay now".
8. **Refunds/voids** — `refundOrder` + `voidGatewayPayment`; dashboard refund action and POS refund route call `refundOrder`. Tests: non-gateway orders unchanged; full and partial gateway refunds recorded only on success with the refund txn id; declined → nothing recorded, clear error; unknown → reservation held, nothing recorded, second attempt refused until resolved; confirmed-but-unrecorded completes on resubmit without a second gateway call; concurrent refunds cannot exceed the ceiling; void card-only.
9. **Settlement data** — `processor_txn_id` on tenders and refund payments, `processor_meta` on tenders (Paymob order id, integration id, source, `is_live`, raw `merchant_commission`); test asserts they are stored. No reconciliation.
10. **Plan gating** — none: the design names no entitlement; stated in the addendum (A1). No code.

## Verification before push

`npx tsc --noEmit` · `npx eslint <touched paths>` · `npm run db:check:test` · full `npm run test` · `npm run pos:typecheck` + `npm run pos:test` (enum + `refund.ts` touched) · Playwright checkout against the fake gateway if the e2e suite can run locally (otherwise say exactly why).

## Review fixes (2026-12-07, after the first push)

One commit per finding, test-first; the design is addendum §A14. For the PR description:

- **Routing depends on an undocumented field.** `obj.profile_id` is not in Paymob's processed-callback field list (only in the redirect sample URL). If the server callback lacks it, no payment is ever applied — prove it with the first test-mode payment (§A9.13).
- **Settlement tables are deferred** (§A10): no settlement API is documented; the facts matching will need are stored (§A11).
- **Behaviour changes reviewers will notice in tests:** fixtures connect live and sign `is_live: true` by default; expiry happens at deadline + grace; another shopper's checkout no longer expires orders; a retry while an attempt is open returns that attempt.

