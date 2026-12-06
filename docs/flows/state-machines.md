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
- **Payment-verification gate:** while `payment_status = pending_verification`, moves to `ready`, `out_for_delivery` and `completed` are refused (`PaymentNotVerifiedError`, code `payment_not_verified`). The order may still be confirmed, prepared, cancelled or rejected; cash-on-delivery orders (`unpaid`) are not affected.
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
| `recordSale`, `addTender` | `paid` if tenders cover the total, else `partially_paid`; `addTender` refuses an order still in `pending_verification` (`PaymentNeedsVerificationError`) | `src/server/pos/record-sale.ts` |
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
    pending_verification --> paid: super admin confirms
    pending_verification --> void: super admin rejects
    open --> paid: super admin marks the subscription paid
    paid --> [*]
    void --> [*]
```

Confirming (or marking paid) activates the tenant's subscription on the invoice's plan.

## 6. Subscription (`subscription_status`)

`src/server/subscription/service.ts` defines an allowed-transition map and a `transition()` function that enforces it:

| From | Allowed next |
|---|---|
| `trialing` | `active`, `past_due`, `canceled` |
| `active` | `past_due`, `canceled` |
| `past_due` | `active`, `suspended`, `canceled` |
| `suspended` | `active`, `canceled` |
| `canceled` | — |

What the running code actually does today:
- Registration creates the subscription as `trialing` with a 14-day `trial_ends_at`.
- `activateSubscriptionForPlan` (invoice confirmed / marked paid) and the admin "force active" action set `active` directly.
- The admin "cancel subscription" action sets `canceled` directly.
- Nothing calls `transition()` outside tests, and nothing sets `past_due` or `suspended` automatically (there is no trial-expiry or dunning job).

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

## 10. Fiscal (ETA) submission (`eta_submission_status`)

Source: `src/server/fiscal/schema.ts` (enum and `eta_submissions`), `src/server/fiscal/enqueue.ts`, `src/server/fiscal/finalize.ts` and the drain in `src/server/fiscal/worker.ts`. One row per fiscal document. Rows exist only for tenants with country `EG` whose `eta_tenant_config.activation_status` is `active` (`isFiscalEnabled`).

```mermaid
stateDiagram-v2
    [*] --> pending: enqueue (sale, refund, B2B invoice request, reconcile sweep, corrected resubmission)
    pending --> submitted: worker submits, ETA returns a submission id
    pending --> accepted: ETA answers the submit or a lookup with a verdict
    pending --> rejected: ETA answers the submit or a lookup with a verdict
    pending --> failed: submission attempt fails
    failed --> submitted: retry succeeds
    failed --> accepted: retry or poll returns a verdict
    failed --> rejected: retry or poll returns a verdict
    failed --> failed: retry fails (backoff, up to 6 attempts)
    submitted --> submitted: poll, ETA still processing
    submitted --> accepted: poll, ETA accepted
    submitted --> rejected: poll, ETA rejected
    submitted --> failed: poll fails (no attempt spent)
    accepted --> [*]
    rejected --> [*]
```

- **Document types (`eta_doc_type`):** `e_receipt` (a sale), `e_invoice` (a B2B sale, or an invoice requested from the dashboard), `return_receipt` (a refund of a sale filed as an e-receipt), `credit_note` (a refund of a sale filed as an e-invoice). One sale gets one document family: a sale with a buyer is filed as an `e_invoice` instead of an `e_receipt`.
- **Who enqueues:** `recordSale` after the sale commits (a failure is logged and does not fail the sale); `issueRefund` inside the refund transaction (`src/server/pos/refund.ts`); `requestB2bInvoice` (`src/server/fiscal/config-service.ts`); and `reconcileMissingReceipts`, the sweep that adopts paid orders with no submission. The sweep is the only enqueue path for paid web and WhatsApp orders; it skips `unpaid`, `pending_verification`, `cancelled` and `rejected` orders, orders newer than 5 minutes, and orders older than 7 days or older than the tenant's ETA activation.
- **Claiming:** the worker claims `pending`, `failed` and `submitted` rows of type `e_receipt`, `return_receipt` and `e_invoice` whose `next_attempt_at` has passed and whose `attempts` is below 6 (`SUBMISSION_MAX_ATTEMPTS`), by pushing `next_attempt_at` out by a 5-minute lease. There is no "in flight" status.
- **`credit_note` rows are never claimed.** `issueRefund` queues one as the visible record that a credit note is owed and alerts the owner, but nothing builds or submits it; it stays `pending`.
- **`failed` is not terminal** until `attempts` reaches the cap. A transient failure increments `attempts` and backs off (`2^attempts × 30s`, or ETA's `Retry-After` if longer). A permanent failure (a document that cannot be built, incomplete ETA configuration, a non-retryable ETA error code) sets `attempts` to the cap at once, writes an audit event and notifies the owner in-app. A failed poll of a row ETA already holds (it has a `submission_uuid`) does not consume an attempt, and such a row is only ever polled, never re-sent. A receipt whose POST may already have reached ETA (`submitted_at` set, no `submission_uuid`) is looked up by its uuid before it is sent again.
- **Deferred, not failed:** a `return_receipt` whose parent e-receipt is not yet accepted, and any row whose tenant or device credential is not `active`, is skipped without spending an attempt.
- **`rejected` is terminal for that row.** A correction is a new `pending` row carrying `reference_old_uuid` (`enqueueCorrectedResubmission`), requested by the owner from the dashboard or `POST /api/dashboard/fiscal/submissions/[id]/resubmit`; only a `rejected` row with an ETA uuid can be corrected. Unique indexes allow one non-rejected row per order and document type, and one per refund and document type.
- **Not statuses:** lateness (past ETA's 24-hour receipt window, `late_notified_at`) and the customer's emailed copy (`customer_emailed_at`, `customer_email_error`) are separate columns on the row.

Related fiscal enums:

| Enum | Values | Notes |
|---|---|---|
| `eta_activation_status` | `not_configured`, `pending`, `active`, `suspended` | per tenant (`eta_tenant_config`), set by the owner in the fiscal configuration; only `active` enqueues or submits anything. There is no transition table. |
| `eta_pos_credential_status` | `registered`, `active`, `expired`, `retired` | per POS device (`eta_pos_credentials`). `CREDENTIAL_TRANSITIONS` in `src/server/fiscal/config-service.ts`: `registered → active`, `active → expired`, `expired → active`, any `→ retired`; `retired` is terminal. A new credential starts as `registered` or `active`. |
| `eta_environment` | `preprod`, `prod` | which ETA environment the tenant submits to |

## 11. Other status enums

| Enum | Values | Notes |
|---|---|---|
| `stock_count_status` | `open`, `committed`, `cancelled` | open → committed via `POST /api/inventory/counts/[id]/commit`; committing twice is rejected. No code path sets `cancelled`. |
| `outbox_status` | `queued`, `sending`, `sent`, `failed` | email outbox drained by the notifications worker (`GET /api/notifications/worker`) |
| `whatsapp_status_queue_status` | `queued`, `sent`, `skipped`, `failed` | WhatsApp order-status messages |
| `customer_status` | `active`, `disabled` | |
| `whatsapp_account_status` | `active`, `disconnected`, `suspended` | |
