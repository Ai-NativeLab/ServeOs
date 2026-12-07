# Loyalty and store credit — plan (G13, issue #251)

Spec: `docs/moai/specs/2026-12-08-loyalty-store-credit-design.md`. Test-first; one commit per item;
push after each item whose tests pass (`git push -u origin feat/251-loyalty-store-credit`).

| # | Item | Done when |
|---|---|---|
| 1 | Spec + plan | committed |
| 2 | **Store credit**: `loyalty_programs`, `loyalty_wallets`, `loyalty_ledger` (append-only trigger), `loyalty_claims`; RLS + isolation tests; `src/lib/loyalty.ts` pure math; `src/server/loyalty/` wallet lock, balance, issue/adjust/redeem/return; refund-to-credit in `issueRefund` (POS + dashboard), loyalty share routing; web spend in `placeOrder`; return on cancel/reject; concurrency test (two racing spends) | targeted tests + tsc + eslint green |
| 3 | **Points**: earn on completion (web transition, POS sale), FIFO lots + lazy expiry + sweep, pro-rata reversal on refunds, redeem with min/max share | as above |
| 4 | **Storefront/account**: balances on the account page, "use my credit / points" at checkout, en/ar strings | i18n parity test green |
| 5 | **POS**: lookup, claim, release routes; sale carries `loyalty`; till UI; replay earns | `pos:typecheck`, `pos:test` |
| 6 | **Fiscal + reports**: `GC` / `P` payment codes (POS + web), liability and per-period report | fiscal tests unchanged + new |
| 7 | **Dashboard**: settings, wallets, ledger, adjustments, refund-form prefill; `loyalty:manage` | tests + audit coverage |

Verification at the end: full `npm run test`, `npm run pos:test`, Playwright for credit at checkout
if the e2e suite can seed here.

## Review fixes (PR notes)

- **Known gap — web-order refunds.** This base has no refund path for web or WhatsApp orders
  (`issueRefund` is bounded by till tenders). Spent credit and points go back through the order
  page's "Return credit and points to the customer" (spec §7); the cash part is refunded outside
  ServeOS until a web refund path exists.
- **Append-only triggers** are in a new migration (0064), not an edit of 0063, which is already
  applied on the test databases. The runtime role owns the tables (spec §3): separate the
  migration role from the runtime role to make the triggers binding.

