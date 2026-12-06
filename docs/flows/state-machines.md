# State Machines

Every status enum in the schema, the transitions the code actually performs, and where each rule lives. Enum values come from the Drizzle schema ([tables.md § Enums](../database/tables.md#enums)).

## 1. Order status (`order_status`)

Source: `nextStatuses()` in `src/server/ordering/state-machine.ts`, enforced by `transitionStatus()` in `src/server/ordering/service.ts`.

```mermaid
stateDiagram-v2
    [*] --> pending: placeOrder
    pending --> confirmed
    pending --> rejected
    pending --> cancelled
    confirmed --> preparing
    confirmed --> cancelled
    preparing --> ready
    preparing --> cancelled
    ready --> out_for_delivery: delivery only
    ready --> completed: pickup only
    ready --> cancelled
    out_for_delivery --> completed
    out_for_delivery --> cancelled
    completed --> [*]
    rejected --> [*]
    cancelled --> [*]
```

| From | Allowed next |
|---|---|
| `pending` | `confirmed`, `rejected`, `cancelled` |
| `confirmed` | `preparing`, `cancelled` |
| `preparing` | `ready`, `cancelled` |
| `ready` | `out_for_delivery` (delivery) or `completed` (pickup), `cancelled` |
| `out_for_delivery` | `completed`, `cancelled` |
| `completed`, `rejected`, `cancelled` | terminal |

**Guards**
- `ready → out_for_delivery` only when `fulfillment_type = delivery`; `ready → completed` only for `pickup`.
- **Prescription gate:** while `rx_review_status = pending`, the only allowed moves are to `cancelled` or `rejected`.
- The UPDATE is guarded on the current status (`WHERE status = <expected>`), so two concurrent transitions cannot both win.
- Customer self-cancel (`POST /api/orders/[token]/cancel`, `cancelOrderByToken`) is only allowed while the order is still `pending`; staff cancels go through `transitionStatus` with the wider rights above.

**Side effects of `transitionStatus`** (same transaction unless noted)
- Inserts an `order_status_events` row and an `order.status_changed` audit event.
- On `cancelled` / `rejected`: restocks the order's items.
- For WhatsApp orders: queues a status message on `confirmed`, `ready` and `out_for_delivery` (`whatsapp_status_queue`).
- After commit: publishes `orders.changed` on the tenant's realtime topic.

## 2. Payment status (`payment_status`)

There is no single transition table; each writer sets the status it owns.

```mermaid
stateDiagram-v2
    [*] --> unpaid: web order, cash
    [*] --> pending_verification: web order, offline method + reference
    [*] --> paid: POS sale, fully tendered
    [*] --> partially_paid: POS sale, under-tendered
    unpaid --> paid: markPaid
    pending_verification --> paid: confirmOrderPayment
    pending_verification --> unpaid: rejectOrderPayment (also cancels the order)
    partially_paid --> paid: addTender
    paid --> partially_refunded: issueRefund
    paid --> refunded: issueRefund
    partially_paid --> partially_refunded: issueRefund
    partially_paid --> refunded: issueRefund
    partially_refunded --> refunded: issueRefund
```

| Writer | Effect | File |
|---|---|---|
| `placeOrder` | `unpaid` for cash; `pending_verification` for InstaPay / Vodafone Cash / mobile wallet (requires a payment reference) | `src/server/ordering/service.ts` |
| `recordSale`, `addTender` | `paid` if tenders cover the total, else `partially_paid` | `src/server/pos/record-sale.ts` |
| `markPaid` | → `paid`; refused for cancelled/rejected orders and for `pending_verification` | `src/server/ordering/service.ts` |
| `confirmOrderPayment` | `pending_verification` → `paid` | same |
| `rejectOrderPayment` | `pending_verification` → `unpaid`, then cancels the order | same |
| `issueRefund` | → `refunded` when net paid reaches zero, else `partially_refunded`; refused for unpaid / pending / cancelled / rejected orders | `src/server/pos/refund.ts` |

## 3. POS shift (`pos_shift_status`)

```mermaid
stateDiagram-v2
    [*] --> open: openShift (opening float)
    open --> open: cash movement / mid-shift count
    open --> closed: closeShift (closing count, variance)
    closed --> [*]
```

- At most one open shift per device: partial unique index `pos_shifts_device_open` on `device_id WHERE status = 'open'`.
- Expected cash = opening float + cash tenders − cash refunds + pay-ins − pay-outs − safe drops (`computeExpectedCash`, `src/server/pos/shift-math.ts`); variance = counted − expected.
- Closing another cashier's drawer, or settling a variance above the tenant's threshold, needs `reconciliation:manage` or a manager grant.
- Cash counts (`cash_count_kind`): `opening`, `mid_shift`, `closing`. Movements (`cash_movement_type`): `pay_in`, `pay_out`, `safe_drop`, `no_sale`.

## 4. Purchase order lifecycle (`po_status`)

Source: `PO_TRANSITIONS` in `src/server/purchasing/status.ts`.

```mermaid
stateDiagram-v2
    [*] --> draft: createDraftPo
    draft --> sent: sendPurchaseOrder
    draft --> cancelled
    sent --> partially_received: postReceipt
    sent --> received: postReceipt
    sent --> cancelled
    partially_received --> partially_received: postReceipt
    partially_received --> received: postReceipt
    received --> closed: closePurchaseOrder
    closed --> [*]
    cancelled --> [*]
```

- `partially_received` cannot be closed or cancelled; only `received` can be closed.
- Re-sending a `sent` PO is allowed (no transition).
- The receipt status is derived from the lines: all lines met → `received`, some received → `partially_received`.
- Side effects: send queues the supplier email in `notification_outbox` and notifies owners/managers; each receipt creates `po_receipts` / `po_receipt_lines`, inventory lots and `receive` ledger rows.
- An invoice total can be entered on `sent`, `partially_received` or `received` POs.

## 5. Subscription invoice (`invoice_status`)

Source: `src/server/billing/service.ts`, `src/server/platform/service.ts`.

```mermaid
stateDiagram-v2
    [*] --> open
    open --> pending_verification: tenant submits payment proof
    open --> void: tenant cancels an unpaid invoice
    pending_verification --> paid: super admin confirms
    pending_verification --> void: super admin rejects
    open --> paid: super admin marks the subscription paid
    open --> paid: fully covered by upgrade credit (method credit)
    paid --> [*]
    void --> [*]
```

- **Amount.** `quotePlanChange()` prices one term of a plan in the tenant's currency (`plan_prices`) at the term's discount (`src/shared/billing-terms.ts`, integer basis points). `amount` is what the tenant pays; `credit` is unused paid time carried over on an upgrade; the term's full price is `amount + credit`.
- **Paid, in one transaction.** Every route to `paid` goes through `settleInTx`: `BillingProvider.settleInvoice` marks the invoice, the subscription moves, the invoice is stamped with the period it bought (`period_start` / `period_end`), and `billing.invoice_paid` is audited — together or not at all.
- **Plan changes** (while a paid period is running):
  - *Renewal* (same plan): the new term is appended to the end of the current period.
  - *Upgrade* (dearer plan): starts when the payment is confirmed. The unused part of what was paid for the current period is credited pro rata by time, in the same currency, rounded down, never taking the invoice below zero (credit beyond the invoice is not refunded). The credit is fixed when the invoice is raised.
  - *Downgrade* (cheaper plan): paid now, takes effect when the current paid period ends (`subscriptions.pending_plan_id`); no refund. Only an upgrade may replace a scheduled downgrade. Moving to Free is simply not renewing.
- **Provisional prices.** A tenant whose currency price is flagged `plan_prices.provisional` (SAR today) cannot raise an invoice for itself and is not shown the figure; billing settings sends it to the enquiry path (`billing/plan-request.ts`).
- Platform MRR is the sum of `(amount + credit) / term_months` over paid invoices whose period covers the day in question, per currency.

## 6. Subscription (`subscription_status`)

`src/server/subscription/service.ts` defines an allowed-transition map and a `transition()` function that enforces it:

| From | Allowed next |
|---|---|
| `trialing` | `active`, `past_due`, `canceled` |
| `active` | `past_due`, `canceled` |
| `past_due` | `active`, `suspended`, `canceled` |
| `suspended` | `active`, `canceled` |
| `canceled` | — |

Who moves it:

- Registration creates the subscription as `trialing` with a 14-day `trial_ends_at` (on the Free plan; `startTrial()` can start a trial on any plan).
- A paid invoice sets `active` for the invoice's term — 1, 3, 6 or 12 months. The billing day-of-month is kept across renewals (a 31st stays month-end).
- The admin "force active" action (and "mark paid" with no invoice to settle) sets `active` **for a real period**: one month from now, or to a date the admin picks. "Cancel subscription" sets `canceled`.
- The **subscription lifecycle job** (`src/server/subscription/lifecycle.ts`, run daily by `.github/workflows/billing-worker.yml` → `GET /api/billing/worker`) makes every automatic move, and makes it through `transition()`:

| When | Move | Owner is told |
|---|---|---|
| trial on a paid plan, 3 days and 1 day before `trial_ends_at` | — | reminder email + in-app |
| trial on a paid plan, `trial_ends_at` passed, not paid | `trialing → past_due` | "trial has ended" |
| trial on the Free plan, `trial_ends_at` passed | `trialing → active` | nothing (there is nothing to pay) |
| paid period, 7 days and 1 day before `current_period_end` | — | renewal reminder |
| paid period ended, no renewal paid | `active → past_due` | "payment overdue — plan kept until *date*" |
| `past_due` for 7 days (`PAST_DUE_GRACE_DAYS`) | `past_due → suspended` | "plan paused" |
| paid-for downgrade, current period ended | plan and period switch to the pending plan | nothing |

Each subscription is handled in one transaction with its row locked; a notice is sent **once per (subscription, kind, period)** (`subscription_notices`, inserted in the same transaction as the status change and the outbox email), so a duplicate, late or concurrent run can neither send twice nor lose an email. The worker answers non-200 if any subscription failed, and the workflow fails if it is not configured.

**A payment awaiting verification pauses the whole overdue path.** While the tenant has an invoice in `pending_verification` the job sends no reminder and no "no payment received" email and moves nothing. Confirmation starts a new period. Rejection resumes the clock from the decision: `subscriptions.dunning_anchor_at` is moved so the tenant has exactly the grace it had left when it submitted the proof, and the owner is told the payment was not confirmed and until when the plan is kept.

### What a tenant is entitled to (the business rule)

Decided in one place, `getEffectivePlan()` in `src/server/entitlements` (rule: `isSubscriptionEntitled`), **from the dates at read time** — so it holds on the end date even if the job runs late:

| Subscription | Entitled to |
|---|---|
| `trialing`, trial not ended | the plan being trialled |
| `active`, period running (or no period: the Free plan) | the subscribed plan |
| `active` / `past_due`, period ended less than 7 days ago | the subscribed plan (grace for a customer who has paid before) |
| past its date, but a payment proof submitted **before** it lapsed is awaiting verification | the subscribed plan, until an admin decides |
| paid-for downgrade whose date has come | the pending (cheaper) plan, whether or not the job has applied it |
| trial ended unpaid; `past_due` past the grace period; `suspended`; `canceled` | **the Free plan's limits and features** |

An expired tenant is never switched off. Its storefront, POS and dashboard keep working, existing branches, products, staff and orders are untouched, and it can pay from Settings → Billing at any time (which returns it to `active`). What it loses is everything above the Free plan: it cannot add branches, products or staff beyond the Free limits, WhatsApp ordering stops starting new conversations, and advanced reporting is locked. `custom_theme` and `custom_domain` are not gated by this rule (those features are built elsewhere).

**Rollout (migration 0057).** Before this rule existed a paid activation was one month and never expired. So that enforcing dates does not drop those tenants on deploy, the migration gives every subscription on a paid plan whose period had already ended (or that had none) a period ending 30 days after it runs, and extends an already-ended paid-plan trial by the same 30 days. The normal reminder sequence then applies.

### Monthly usage caps (orders, WhatsApp messages)

`checkUsage()` / `getUsage()` in `src/server/entitlements`. Usage is counted per **calendar month in the tenant's time zone**, in one row per (tenant, metric, month) that is incremented with a single atomic upsert. Each cap has a **10% grace band** (`USAGE_GRACE_PERCENT`): `ok` → `warning` at 80% → `grace` at 100% → `exceeded` at 110%. The owner gets one in-app alert and one email at each of the three levels — at most once per level per month, however many orders cross it at once — and the dashboard shows an upgrade prompt on every page from 80%.

- **Orders.** A shopper's order is never refused because of the merchant's plan: `placeOrder` meters and never checks. The consequence is the merchant's. Beyond the grace band the merchant cannot add **products or branches** until the month rolls over or the plan is upgraded (the forms say why); taking, viewing and fulfilling orders is unaffected. Staff are deliberately not part of this: replacing someone who left must not wait a month.
- **WhatsApp messages.** Counted per message sent. Beyond the grace band, order-status messages are skipped (`skip_reason = plan_message_limit`) and a NEW conversation is answered with a single link to the storefront instead of the ordering bot. A conversation already in progress is always finished — also when the plan itself lapses mid-conversation — so no order is refused mid-checkout.
- **Staff.** A hard limit, checked when a staff member is created (active, non-owner users). Not affected by the order cap.

## 7. Tenant and onboarding application (`tenant_status`, `application_status`)

```mermaid
stateDiagram-v2
    state Tenant {
        [*] --> trial: registration
        trial --> active: super admin approves
        trial --> rejected: super admin rejects
        active --> suspended: super admin suspends
        suspended --> active: super admin activates
    }
    state Application {
        [*] --> pending
        pending --> approved
        pending --> rejected
    }
```

- Registration (`src/server/onboarding/service.ts`) creates the tenant with status `trial`, its owner, roles, a `trialing` subscription and a `pending` onboarding application. The column default is `onboarding`, but the registration path does not use it.
- Approve/reject update the tenant and the application together (`src/server/platform/service.ts`).
- Storefront routes serve only `active` and `trial` tenants (`isTenantServable`).

## 8. WhatsApp conversation (`whatsapp_conversation_state`)

Source: `src/server/whatsapp/reducer.ts` (pure reducer) and `runner.ts`.

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> branch: start (several branches)
    idle --> categories: start (one branch)
    idle --> cart: re-order last cart
    branch --> categories
    categories --> products
    products --> variant: product has variants
    products --> cart: add item
    variant --> cart
    cart --> categories: add more
    cart --> fulfillment: checkout
    fulfillment --> contact: pickup
    contact --> confirm
    confirm --> placed: yes (order placed)
    confirm --> cart: no
    placed --> idle: next message
```

- **Handoff to the storefront** (state unchanged, a single-use link is sent): choosing **delivery** at `fulfillment`, or a product with **required modifiers** at `products`.
- **Reset to `idle`** (cart cleared): cancel or restart words from any state, and any conversation idle longer than the 24-hour TTL.
- Taps on a superseded message are rejected by a per-conversation version stamp.

## 9. Prescriptions (`prescription_status`, `rx_review_status`)

```mermaid
stateDiagram-v2
    state Prescription {
        [*] --> pending: customer uploads
        pending --> approved: reviewer approves
        pending --> rejected: reviewer rejects
    }
    state OrderRxReview {
        [*] --> not_required: no prescription items
        [*] --> pending_review: has prescription items
        pending_review --> approved_review: prescription approved
        pending_review --> rejected_review: prescription rejected
    }
```

(`pending_review` / `approved_review` / `rejected_review` are the `pending` / `approved` / `rejected` values of `rx_review_status`, renamed only so the diagram's two states don't collide.)

- An order with any `requires_prescription` product needs a signed-in customer with a pending, unattached prescription; `placeOrder` attaches it to the order and sets `rx_review_status = pending`.
- `reviewPrescription` sets the prescription status and the order's `rx_review_status` in one transaction. It does **not** change the order status; staff then confirm, reject or cancel the order.
- While `rx_review_status = pending` the order can only be rejected or cancelled (§1).

## 10. Other status enums

| Enum | Values | Notes |
|---|---|---|
| `stock_count_status` | `open`, `committed`, `cancelled` | open → committed via `POST /api/inventory/counts/[id]/commit`; committing twice is rejected |
| `outbox_status` | `queued`, `sending`, `sent`, `failed` | email outbox drained by the notifications worker |
| `whatsapp_status_queue_status` | `queued`, `sent`, `skipped`, `failed` | WhatsApp order-status messages |
| `customer_status` | `active`, `disabled` | |
| `whatsapp_account_status` | `active`, `disconnected`, `suspended` | |
