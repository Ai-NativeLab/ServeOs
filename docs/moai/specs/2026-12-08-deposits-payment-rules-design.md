# G8 — Deposits and payment-method rules (design)

**Issue:** #232 (package G8 of #214) · **Branch:** `feat/232-deposits-payment-rules`, stacked on `feat/49-payment-gateway`
**Builds on:** the payments addendum (`docs/ailab/specs/2026-07-24-payments-gateway-and-reconciliation-design.md` §A1–A14), offline proof (R4), the order state machine, `pos/refund.ts`, the fiscal pipeline (`src/server/fiscal/`).
**Done when:** an order can require a 20% deposit, is paid online or by proof, and shows the balance due to the cashier (and, later, the courier).

Every rule below is a decision, not an option. Where a rule depends on something no document in this repo confirms, it is marked **UNVERIFIED** and listed in §9.

## 1. What exists on this base (read, not assumed)

- `payment_status` already has `partially_paid`; only the POS uses it (`recordSale` / `addTender`, derived from Σ `order_payments`).
- `order_payments` holds only money actually received (gateway rows only once captured, §A4). The refund ceiling, X/Z reports and sales history are plain sums over it.
- Web orders paid by offline proof or cash have **no** `order_payments` row today; card/wallet orders get one from the webhook.
- Stock is deducted at `placeOrder` for every web order and reversed on cancel/expiry.
- The fiscal sweep (`reconcileMissingReceipts`) files ONE e-receipt per order for any order not `unpaid`/`pending_verification`/cancelled, placed within the last 7 days; `buildReceipt` reports `total = orders.total`, `dateTimeIssued = orders.placedAt` and one payment-method code (largest tender).
- No couriers, no promotions engine and no order-protection/customer-risk scoring exist on this base.

## 2. Deposit rules (item 2)

One policy per tenant, table `deposit_policies` (tenant-scoped, FORCE RLS):

| Column | Meaning |
|---|---|
| `enabled` | off by default; a store without a row or with `enabled=false` sees no change anywhere |
| `percent` | integer 1–99: share of the order total taken up front |
| `min_order_total` | numeric, nullable: a deposit applies only when the order total is **≥** this |
| `applies_to_pickup`, `applies_to_delivery` | which fulfilment types require it (at least one must be on) |
| `updated_by_user_id`, timestamps | |

**Amount.** `deposit = round(total × percent / 100)` to **whole currency units** (half up, computed on integer minor units, no floats), by `computeDeposit` in `src/lib/deposit.ts` (shared by checkout, server and order page). If the rounded deposit is 0 or ≥ the total, **no deposit applies** and the order follows the normal rules. The deposit is computed once at placement and stored on `orders.deposit_amount` (null for every other order); later policy changes never touch placed orders.

**Where it applies.** Web storefront orders only. POS sales are paid at the till; WhatsApp has no checkout page — both out of scope.

**Customer history hook.** "Only for customers whose history is poor" needs order protection, which this base does not have. `depositRequiredByCustomerRisk()` exists in the deposits module and always answers `not_assessed` (so the policy applies to everyone); there is no setting for it. The order-protection package replaces its body.

**Settings.** Dashboard → Settings → *Deposits & payment rules*, gated by `payments:manage` (owner — the same permission as connecting the gateway). Saving emits `payment.deposit_policy_updated` with before/after values.

## 3. Checkout (item 3)

- When a deposit applies, **cash is refused** (`DepositPaymentMethodError`, both languages): the deposit must be paid online (card/wallet through the store's own gateway, exactly as #49) or by offline proof (InstaPay, Vodafone Cash, mobile wallet, bank, with the reference/receipt rules of R4).
- `placeOrder` creates the order `pending`, stores `deposit_amount`, and:
  - card/wallet → `unpaid`, `payment_due_at` set as today; `startOrderPayment` charges **the deposit**, not the total (`amountDueOnline(order) = deposit_amount ?? total`). The webhook's amount check compares against the same figure; on a verified capture it writes ONE tender of the deposit and sets `partially_paid`.
  - offline proof → `pending_verification` as today. When the merchant confirms, a tender row is written for the deposit (`method = other`, `reference = "<method>:<shopper reference>"`, `taken_by_user_id` = the confirming user, `client_payment_id = deposit:<orderId>`) and the order becomes `partially_paid`. Reject → cancelled, nothing was received, nothing to refund.
- Every amount comes from the server's stored totals. The checkout form shows the same breakdown (total, deposit now, balance on delivery/pickup) from the policy the page was rendered with; the order page shows the stored figures.
- All shopper strings in `src/lib/i18n/{en,ar}.ts`.

### Payment status of a deposit order

```
gateway:  unpaid ──(verified capture of the deposit)──► partially_paid ──(balance recorded)──► paid
            └─ deadline passed (as §A5/A14.3) ─► cancelled (payment_expired), stock returned
offline:  pending_verification ──(merchant confirms)──► partially_paid ──(balance recorded)──► paid
            └─ merchant rejects ─► cancelled, stock returned
```

## 4. Fulfilment (item 4)

- **Stock** is held from placement (unchanged), returned on expiry, rejection or cancellation.
- **Balance due** = `total − Σ order_payments` (the deposit is a tender). Shown on the order page (shopper), the dashboard order page and list, and the POS orders queue.
- **Gate.** Unpaid gateway deposit → only cancel/reject (existing #49 rule); `pending_verification` → existing release gate; `partially_paid` → the order may be confirmed, prepared, made ready and sent out; **`completed` is refused while a balance is due** (`BalanceDueError`): recording the balance completes the payment.
- **Recording the balance.**
  - Dashboard: *Record balance* on the order (`orders:manage`, as "mark paid"): amount is always the server's balance (never typed), writes one tender, sets `paid`, audit `payment.balance_recorded`. "Mark paid" is refused on a deposit order (it would set `paid` with no tender and break every sum). **Review decision (R4 below):** this is money taken *outside the till*, so the choices are *collected by courier*, *bank transfer*, *card terminal* and *other* — never plain cash — each with a required reference; the tender stores the choice in `order_payments.collected_via` (method `card` for a terminal slip, `other` for the rest) and has no shift.
  - POS: the orders queue shows the balance and a *Collect balance (cash)* action that uses the existing `addTender` route; `addTender` refuses a deposit order whose deposit is not confirmed yet and never accepts more than the balance (existing cap). Counter cash goes this way, so it lands in the open shift and its X/Z reports.
  - **Serialization (review fix).** `addTender` locks the order row before reading it (as `recordBalancePayment` does), so the dashboard and the till recording the balance at the same moment cannot both pass the cap, and a tender is refused on any cancelled/rejected order under that lock.
  - **Daily report.** Dashboard → Payments → *Collected outside the till* lists, per day in the store's timezone, every balance recorded on the dashboard (order, how, reference, who, amount, total).
- **Courier hook.** There are no couriers on this base. `cashToCollect(order, tenders)` in the deposits module returns the balance (not the total) for the future courier package's cash-on-delivery amount.

## 5. Cancellation and refunds (item 5)

- **Store cancels/rejects a gateway deposit order after the deposit** → the existing automatic refund (§A14.2) runs for `partially_paid` too, for the gateway-paid amount only (deposit − earlier gateway refunds). Declined/unknown → existing alert + refund form.
- **Store cancels an offline-proof deposit order after confirmation** → no money can move automatically. The order is cancelled, owners get an in-app alert and `payment.deposit_refund_due` is audited. The merchant returns the money themselves and records it with the refund form (method cash/other with a reference), which is allowed on a cancelled deposit order and bounded by the existing ceiling.
- **Shopper self-cancel** is refused once a deposit is confirmed (`partially_paid`) — and, after review, once *any* payment is confirmed or recorded on the order: the store cancels, so the refund happens. `cancelOrderByToken` locks the order row and its guarded update also requires `payment_status` `unpaid` or `pending_verification`, so a merchant confirming the transfer at the same moment always wins or always loses cleanly.
- **Every close path alerts.** Whatever closes a deposit order (store cancel/reject, shopper cancel, payment expiry) runs the same post-commit check: money taken by hand on it raises the owner alert and `payment.deposit_refund_due`. (After the shopper and expiry guards above it can only fire from the store's path; the check stays on the others as a backstop.)
- **Refund split after full payment.** A deposit order can hold two kinds of money. For deposit orders only:
  - refund payments by **card/wallet** on an order whose deposit was paid through the gateway go back through the gateway, bounded by **gateway-paid − gateway-refunded** (checked under the order lock with the existing reservation);
  - refund payments by **cash/other/store credit** are recorded directly, bounded by **non-gateway-paid − non-gateway-refunded** (checked inside `issueRefund` under the order lock);
  - one refund mixing both is refused ("refund the online deposit and the balance separately"), so each recorded refund matches exactly one movement of money.
  - **Routed by how each payment was taken (review fix), not by the refund's method.** A card refund goes to Paymob only when the card money came through Paymob: a balance paid on a card terminal (at the till or recorded on the dashboard) is refunded in person. The refund carries `source: online | in_person`; the dashboard form offers *Card (online, Paymob)* and *Card (in person, card terminal)*. Without a source, a card refund follows the only kind of card money the order holds, and is refused when it holds both.
  - Validation (reason, lines, quantities, partial lines = payments, VAT split) is the existing `pos/refund.ts` path, unchanged.
- A card **void** is refused on a deposit order at every stage (going ahead, fully paid, cancelled) — it would reverse the whole deposit; the deposit goes back as a refund.
- Before the balance is in, a deposit order is refundable only once cancelled or rejected — never while it is going ahead on its deposit.
- Non-deposit orders: unchanged (a gateway order still refunds only through the gateway).

## 6. Deposits on ETA documents (item 1 decision)

The existing fiscal design files **one document per sale** (receipt v1.2 carries one total and one payment-method code; there is no partial-payment or advance-payment document anywhere in `src/server/fiscal/` or `docs/references/eta/`). So:

- **One e-receipt for the whole order, issued at full payment.** The sweep skips a deposit order while it is `partially_paid`; when the balance is recorded (dashboard or POS) the receipt is enqueued and finalized right after commit (catch-and-log, the `recordSale` pattern), with the sweep as backstop. Its payment-method code is the largest tender (existing rule).
- **Cancelled before full payment:** no receipt exists, so the deposit refund queues nothing (`refundFiscalFollowUp` → `none`, existing).
- **Refund after full payment:** a return receipt against that e-receipt, exactly as today.
- No per-payment documents. See §9 for what this rests on.
- **Review note (R5).** Law 67/2016 may make a partial collection (the deposit, or a balance taken before delivery) a tax point of its own, which would need a document at receipt. A tax adviser must confirm before this ships to an ETA-filing store; until then the one-receipt-at-full-payment rule stands as designed.

## 7. Payment-method rules (item 6)

Table `payment_method_rules` (tenant-scoped, FORCE RLS), unique per `(tenant, method)`: `kind` (`fee` | `discount`), `value_type` (`fixed` | `percent`), `value` (numeric; percent 0–100 exclusive of 0, fixed > 0), `enabled`. Same settings page and permission; audited `payment.method_rule_updated` / `payment.method_rule_removed`. Applies to **web orders** only, by the order's `payment_method` (for a deposit order, the method the deposit is paid with); POS and WhatsApp compute the same function with no rule.

**Where it sits** (`computeCheckoutTotals` in `src/lib/order-totals.ts`, which wraps the unchanged `computeOrderTotals`):

1. line discounts → order and trade discounts (and any future promotion) → **goods subtotal after discounts**;
2. **method discount** = rule on that subtotal (capped at it), applied **before service charge and VAT** — it lowers the taxable base like any other discount;
3. service charge and VAT on the result (existing);
4. **method fee** = rule on the same goods subtotal after discounts, added **after VAT, beside the delivery fee, outside the VAT base** (the delivery fee's existing treatment);
5. delivery fee (existing). Percentages never include VAT, service charge or delivery. 2-dp rounding as everywhere in that file.

**Stored:** `orders.payment_method_discount` (also included in `orders.discount_amount`, the order-level discount slot — the trade-discount precedent) and `orders.payment_method_fee` (default 0).

**On ETA documents:** the discount is part of `discount_amount`, which the existing builder pushes down onto the item lines (no new code). The fee is its own document line classified by a new `feeLines.paymentFee` entry in the store's ETA settings (like the delivery fee: no VAT on the line); an order with a fee and no classification fails visibly with `FeeLineConfigMissingError`, as a delivery fee does today. The VAT identity in `vatMode` adds the fee.

**ETA-filing stores (review decision R5).** Until a tax adviser confirms that a payment-method fee may sit outside the VAT base (§9.4), a fee cannot be enabled for a tenant whose ETA activation is `active` (`PaymentFeeBlockedByFiscalError`, explained on the settings page); a fee saved before activation is not charged while ETA is active (checkout and `placeOrder` both drop it). Discounts stay allowed.

**Changing method at checkout** recomputes the breakdown on the client from the rules the page was rendered with; the server recomputes and stores the authoritative figures.

## 8. Out of scope

Courier cash-on-delivery (no couriers; hook only) · risk-based deposits (no order protection; hook only) · deposits on POS or WhatsApp orders · paying the balance online (a "pay balance" link) · instalments or more than one deposit · changing an order's deposit after placement · a document per payment on ETA · method rules on POS/WhatsApp · plan gating (none, as §A12).

## 9. UNVERIFIED

1. **Tax point of a deposit.** Whether Egyptian VAT (Law 67/2016) makes a received deposit taxable at receipt, requiring a document then, is not in `docs/references/eta/` or the fiscal design. This design files at full payment. Tax adviser.
2. **Late filing.** `buildReceipt` dates the receipt at `placedAt`; a balance recorded more than 24 hours after placement files a receipt older than ETA's 24-hour window (the same exposure cash-on-delivery orders have today). Not changed here.
3. **7-day sweep horizon.** A balance recorded more than 7 days after placement relies on the direct enqueue at balance time; if that enqueue fails, the sweep will not adopt it.
4. **VAT on a payment-method fee.** Treated like the delivery fee (outside the base). A fee for a service may be taxable. Tax adviser.
5. **ETA classification of the fee line** (item code, tax type) is the merchant's entry, as for delivery.
6. **A refunded payment-method fee on a return receipt.** The existing return-receipt builder reports refund money that no refund line names as a service-charge line (`buildReturnReceipt`); a refund that includes a payment fee (or a delivery fee, today) is classified that way. Not changed here.
7. **Paymob amount for a deposit.** The intention carries one item "Deposit for order #N" summing to the amount (documented rule §A2); that Paymob's hosted page shows the deposit wording is not checked.

## 10. Review decisions (2026-12-08) — defaults for the owner to confirm

| # | Decision | Default taken |
|---|---|---|
| R4 | Shiftless cash | The dashboard never records plain cash: *collected by courier*, *bank transfer*, *card terminal*, *other*, each with a required reference, stored in `order_payments.collected_via` (no shift). Counter cash goes through the till (shift, X/Z). A daily *Collected outside the till* report lists the dashboard recordings. |
| R5 | Fiscal | One e-receipt at full payment, as designed; Law 67/2016 may make a partial collection a tax point — tax adviser to confirm. Until the adviser confirms a payment-method fee may be untaxed, no fee can be enabled while ETA is active (a discount can). |
| — | Shopper cancel | Refused once any payment on the order is confirmed or recorded (not only a deposit). |
| — | Refund routing | By how the money was taken (gateway vs in person); an ambiguous card refund asks for the source. |
| — | Verification queue | Shows the amount due for that payment (the deposit on a deposit order) with the total for context. |

