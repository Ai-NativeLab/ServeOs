# ServeOS — Payments, Gateway & Transaction Reconciliation Design

**Date:** 2026-07-24
**Status:** Draft — pending review
**Scope:** Specs **6 (Payments & Gateway)** and **7 (Transaction Reconciliation)** of the core-POS roadmap, combined here because 7 cannot be tested without 6 producing something to reconcile against. Part A introduces the first real payment gateway; Part B ties every peso of every order — cash, card, online, refund — back to what actually landed. This spec **depends on two prerequisites that are not yet written**: **Spec 2 — Shifts & Cash Drawer** (the `cash_counts` / drawer-per-shift model the cash-reconciliation layer reads) and **Spec 3 — Refunds & Sales History** (refund tenders and restock, which the settlement and daily-close math must net out). Where this spec needs a table from 2 or 3, it names it and treats it as an input, not something it defines.

## Context

Payment in ServeOS today is a single boolean-ish fact. `orders.paymentStatus` is `unpaid | partially_paid | paid`; `orders.paymentMethod` is an enum with exactly **one** value, `cash` (`src/server/ordering/schema.ts:11`). The web storefront's checkout button literally says **"Place order (Cash)"** (`src/app/checkout/CheckoutForm.tsx:306`) and the order is settled later by a manual `markPaid` (`src/server/ordering/service.ts:400`). The POS records tenders in `order_payments` with a `method` of `cash | card | other` (`src/server/pos/tender-schema.ts:8`), but **nothing is processed**: a `card` tender is a note that a card was swiped on some standalone terminal, with an optional free-text `reference`. There is no gateway, no capture, no webhook, no settlement file — and therefore nothing to reconcile a day's takings against beyond the honesty of the person at the till.

The one piece of prior art worth mirroring is `BillingProvider` (`src/server/billing/provider.ts`): a tiny `interface` (`createInvoice`, `settleInvoice`) with one concrete `ManualBillingProvider` behind it and a clean `index.ts` re-export. That is exactly the shape the gateway layer should take.

## Problem

Two gaps, one causal chain. First, ServeOS cannot take money online — a customer who wants to pay by card on the storefront can't; cash-on-collection is the only path, which is a non-starter for delivery and for any tenant whose customers expect to prepay. Second, and downstream of the first, an owner has **no way to prove the day balanced**. Cash in the drawer is unverified against sales; card takings live only as free-text references; and there is no external truth — no gateway payout — to check any of it against. "Did we actually receive the money the system says we sold?" is unanswerable.

## Goal

Make money **received**, not just recorded. Introduce a `PaymentGateway` abstraction and a first real integration so the storefront can take card/wallet payments online, confirmed by a verified webhook, written as a first-class tender. Then close the loop: reconcile every order's tenders to its total, every shift's counted cash to its expected cash, and every gateway payout to the tenders it claims to settle — and roll all three into a single daily-close report that can be anchored into the tamper-evident audit chain.

## Decisions (locked)

Inherited from the roadmap (`docs/ROADMAP.md`, decisions D2 and D3) and binding on this spec.

| Decision | Choice |
|---|---|
| Payment gateway (D3) | **Paymob first**, behind a `PaymentGateway` provider interface that mirrors `BillingProvider`. EG/EGP-native. Tap, Checkout.com, Fawry, Stripe are future providers on the same interface. *Recommended — pending owner sign-off.* |
| Reconciliation scope (D2) | **Daily close + cash drawer + external settlement.** Three layers: order↔tender integrity, counted-cash-per-shift, and gateway-payout-vs-recorded-tender matching. |
| Online payment model | **Prepayment via gateway, webhook-confirmed.** The webhook — never the browser redirect — is the source of truth that flips `paymentStatus`. |
| Tender authority | **`order_payments` stays the single money source of truth.** Online payments become rows in it, alongside POS tenders; `orders.paymentMethod` remains legacy-web-only. |
| POS card tenders | **Record-only by default.** No integrated terminal in v1; a card tender carries a `reference`. An integrated-terminal path is designed for but not built. |
| Money convention | **Unchanged.** All monetary values remain `numeric` strings via `money(n)` (`src/server/ordering/service.ts:55`). Gateways deal in **minor units** (piastres); conversion happens only at the provider boundary. |
| Reconciliation authority | **Server-computed, immutable runs.** A `reconciliation_run` is a snapshot; re-running produces a new row rather than mutating an old one. Exceptions are the actionable output. |

## Non-goals (deferred by explicit decision)

- **Shifts, cash drawer, `cash_counts`** → **Spec 2** (prerequisite). Part B's cash layer *reads* that model; it does not define it. Until Spec 2 lands, the cash layer degrades to "unavailable", not "wrong".
- **Refund mechanics, restock, refund receipts** → **Spec 3** (prerequisite). This spec consumes refund tenders as negative/refund-typed rows; it does not build the refund UI or `gateway.refund()` call sites beyond the interface method.
- **Integrated POS card terminals** (physical PIN pads) → later. The `PaymentGateway` interface leaves room; v1 POS card is record-only.
- **Payouts/settlement reconciliation for cash-on-collection delivery couriers** → out of scope; that's an operations concern, not a gateway one.
- **Multi-currency per tenant, FX, split settlement across providers** → out of scope. One gateway, one currency (the tenant's) per tenant in v1.
- **Subscription/plan billing** — that is `BillingProvider`'s job and stays separate; this spec is customer-order payments only.

---

## Part A — Payments & Gateway

### The provider interface

A new `PaymentGateway` interface (`src/server/payments/provider.ts`), shaped exactly like `BillingProvider`: a `readonly name`, and a small set of async methods. One concrete implementation ships in v1 — `PaymobGateway` — with the others named as future work on the same contract.

```
export interface PaymentGateway {
  readonly name: string;                                    // "paymob"
  createPayment(input: CreatePaymentInput): Promise<PaymentIntent>;   // → hosted/embedded checkout
  capture(processorTxnId: string): Promise<PaymentResult>;            // for auth/capture flows
  refund(processorTxnId: string, amountMinor: number): Promise<RefundResult>; // used by Spec 3
  parseWebhook(raw: RawWebhook): ParsedWebhook;             // verify signature + normalize
  fetchSettlement(dateRange: DateRange): Promise<SettlementBatch>;    // pull payout/settlement lines
}
```

`createPayment` takes `{ tenantId, orderId, amountMinor, currency, customer, returnUrl }` and returns a `PaymentIntent` carrying the `processorTxnId` and a `checkoutUrl` (redirect) or `iframeToken` (embedded). `parseWebhook` is pure — it takes the raw body + headers, **verifies the HMAC signature**, and returns a normalized `{ processorTxnId, status, amountMinor, paidAt }` or throws `WebhookSignatureError`. `fetchSettlement` is what Part B's external-settlement layer calls.

**Why Paymob first (recommended, pending owner sign-off).** Every tenant today defaults to `country = "EG"`, `currency = "EGP"`, `timezone = "Africa/Cairo"` (`src/server/tenancy/schema.ts:18-21`); the only other supported country is `SA`. Paymob is the dominant Egyptian PSP: it settles in EGP, supports local cards (Meeza), mobile wallets, and installment rails that an EG/EGP-native customer base expects, and it exposes exactly the create-intent → hosted-iframe → webhook → settlement-report flow this design is built around. Choosing it first means the first integration exercises the interface against the market ServeOS actually serves. `TapGateway`, `CheckoutComGateway`, `FawryGateway` (EG cash-voucher / reference-pay), and `StripeGateway` are all expressible on the identical interface and are deferred until a tenant needs them — a `SA`-country tenant, for instance, would want Tap or Checkout.com. **This choice needs the owner's sign-off (roadmap open question #1) before implementation starts.**

### Data model

Per the roadmap's canonical names, Part A **extends `order_payments`** and adds **one** new table. Settlement tables live in Part B where they are consumed.

#### Extended: `order_payments`

The tender table gains gateway provenance. All new columns are nullable so existing cash/POS rows are untouched.

| Column | Notes |
|---|---|
| `method` | enum `pos_tender_method` — **extended** from `cash \| card \| other` to add `wallet` and `online`. `online` marks a web-storefront gateway payment; `card` stays for POS card tenders (record-only or, later, integrated-terminal). |
| `gatewayProvider` | text, nullable — the `PaymentGateway.name` (`"paymob"`). Null for cash/manual tenders. |
| `processorTxnId` | text, nullable — the gateway's transaction id. **The join key** the settlement layer (Part B) matches payouts on. Indexed. |
| `status` | text, nullable — tender lifecycle for gateway rows: `pending \| authorized \| captured \| failed \| refunded`. Null (implicitly captured) for cash. |
| *existing* | `amount`, `tipAmount`, `tenderedAmount`, `changeAmount`, `reference`, `takenByUserId`, `shiftId`, `clientPaymentId`, `createdAt` — unchanged. `takenByUserId` becomes **nullable** because an online payment has no cashier; a system-actor sentinel or null is used. |

The `(orderId, clientPaymentId)` unique index already present is reused for online idempotency: the checkout session's id is the `clientPaymentId`.

#### New: `payment_gateway_events`

Every inbound webhook, stored raw, deduped, and verified — the audit trail for anything the gateway ever told us. Append-only.

| Column | Notes |
|---|---|
| `id`, `tenantId` | tenant-scoped, FORCE RLS. |
| `provider` | text — `"paymob"`. |
| `eventId` | text — the provider's own event/delivery id. **Unique with `provider`** — the idempotency key. |
| `processorTxnId` | text, nullable — links the event to an `order_payments` row once matched. |
| `orderId` | uuid, nullable — resolved from `processorTxnId` at handling time. |
| `type` | text — normalized: `payment.succeeded \| payment.failed \| payment.refunded`. |
| `signatureValid` | boolean — result of HMAC verification. A `false` row is stored (for forensics) but **never** acted on. |
| `rawPayload` | jsonb — the verbatim body, for replay and dispute evidence. |
| `processedAt` | timestamp, nullable — set when the handler finished; null = received-not-yet-applied. |
| `createdAt` | |

Unique index on `(provider, eventId)`. This is the webhook dedupe: a provider that retries a delivery hits the unique constraint, the second insert is a no-op, and no second tender is written.

### Authorization

New permission `payments:manage` (owner + manager), added to `src/server/rbac/permissions.ts` alongside the existing `pos:*` keys. It gates provider configuration (API keys, webhook secrets), manual capture/void from the dashboard, and viewing raw gateway events. **The customer-facing create-payment call needs no permission** — it is initiated by the storefront on the customer's own order, exactly as `placeOrder` is today. **The webhook endpoint is unauthenticated by RBAC and authenticated by signature**: it carries no user session, so `parseWebhook`'s HMAC check *is* its authorization. Refunds route through Spec 3's `pos:refund`; this spec only exposes the `gateway.refund()` primitive.

### API

Online payment lives on the public storefront surface (`/api/`), not the device-authenticated POS surface (`/api/pos/v1/`).

- `POST /api/orders` — **unchanged as the order-creating call**, but the response is extended: when the tenant has a gateway configured and the customer chose to prepay, the server calls `gateway.createPayment` and returns `{ ...order, payment: { checkoutUrl | iframeToken, processorTxnId } }`. The order is created `paymentStatus: "unpaid"`; **no tender is written yet.** Cash-on-collection omits the payment block and behaves exactly as today ("Place order (Cash)" stays a valid path).
- `POST /api/payments/webhook/:provider` — the gateway callback. Reads the raw body, `parseWebhook` verifies the signature, dedupes on `(provider, eventId)`, and on a `payment.succeeded` writes the `order_payments` row (`method: "online"`, `gatewayProvider`, `processorTxnId`, `status: "captured"`) **and** flips `orders.paymentStatus` to `paid` — in one transaction. Always returns `200` once persisted (even for a duplicate) so the provider stops retrying; returns `400` only on a signature failure.
- `GET /api/orders/[token]/status` — **extended** to surface `paymentStatus` so the storefront's post-redirect "thank you" page can poll for confirmation rather than trusting the redirect.
- `POST /api/payments/:orderId/capture` and `POST /api/payments/:orderId/refund` — dashboard, `payments:manage` (refund also needs Spec 3). Thin wrappers over `gateway.capture` / `gateway.refund`.

The web checkout gains a payment-method choice (**Card / Wallet / Cash on collection**) ahead of the current single button; the redirect/iframe replaces the immediate order confirmation for prepaid orders, and the confirmation page becomes webhook-driven.

### Architecture — online payment (webhook-confirmed)

The redirect tells the *browser* the payment probably worked; the webhook tells the *server* it definitely did. Only the second writes money.

```
  Storefront            ServeOS API              PaymentGateway            Paymob
  (browser)             (/api/…)                 (PaymobGateway)           (PSP)
     │                     │                          │                     │
     │  POST /api/orders   │                          │                     │
     │────────────────────►│  placeOrder() → order    │                     │
     │                     │  (paymentStatus=unpaid)  │                     │
     │                     │  createPayment() ───────►│  create intent ────►│
     │                     │                          │◄─── processorTxnId ─│
     │◄── checkoutUrl / ───│                          │                     │
     │    iframeToken      │                          │                     │
     │                                                                      │
     │  redirect / iframe: customer enters card ───────────────────────────►│
     │◄─────────────── 3DS / OTP challenge, then return to returnUrl ───────│
     │                     │                          │                     │
     │                     │   POST /api/payments/webhook/paymob  ◄──────────│  (server→server)
     │                     │   parseWebhook(): verify HMAC                   │
     │                     │   dedupe (provider,eventId) in                  │
     │                     │     payment_gateway_events                      │
     │                     │   ┌──────────── one tx ─────────────┐           │
     │                     │   │ insert order_payments           │           │
     │                     │   │   (method=online, captured)     │           │
     │                     │   │ update orders.paymentStatus=paid│           │
     │                     │   └─────────────────────────────────┘           │
     │  GET status (poll) ►│   paymentStatus: paid                           │
     │◄── "Payment confirmed"                                                │
```

Cash-on-collection skips the entire right half: `POST /api/orders` returns the order with no payment block, and it settles later exactly as it does today.

### Error handling / edge cases

- **Duplicate webhook delivery:** the `(provider, eventId)` unique constraint absorbs it — second insert is a no-op, no double tender. Return `200`.
- **Invalid signature:** stored with `signatureValid = false`, **never acted on**, return `400`. Alerts on a threshold (possible spoofing).
- **Webhook arrives before the browser returns** (common): the order is already `paid` by the time the confirmation page polls — the redirect landing simply reflects it. No ordering assumption is made.
- **Webhook never arrives:** a reconciliation-time sweep (Part B) and `fetchSettlement` catch the orphaned intent; the order stays `unpaid` and is visible as such. A scheduled poll of pending intents older than N minutes can also self-heal.
- **Customer abandons at the gateway:** order remains `unpaid`; no tender; eligible for cleanup. Never silently "paid".
- **Amount mismatch** (webhook amount ≠ order total): tender written but flagged; `paymentStatus` **not** flipped to `paid`; raised as a reconciliation exception. Loud, not silent.
- **Partial capture / auth-then-capture:** `status` tracks `authorized` vs `captured`; `paymentStatus` flips only on capture.
- **Refund after settlement:** handled as a negative movement in Part B's settlement math; the tender `status` becomes `refunded` (Spec 3 owns the trigger).
- **Provider not configured:** `createPayment` is skipped; storefront offers only cash-on-collection. No hard failure.

### Testing

- **`parseWebhook` (unit, pure):** valid signature parses; tampered body throws `WebhookSignatureError`; each event type normalizes correctly; minor-unit → `money()` conversion is exact.
- **Idempotency:** the same `(provider, eventId)` delivered twice writes one tender and one event row; concurrent deliveries serialize on the unique index.
- **Flow (Vitest):** `POST /api/orders` with prepay returns a `checkoutUrl` and an `unpaid` order; the webhook then writes an `online` tender and flips to `paid` in one transaction; cash-on-collection still returns an order with no payment block.
- **Amount-mismatch webhook** does not flip `paymentStatus` and raises an exception.
- **Provider abstraction:** a fake `PaymentGateway` (mirroring `manual-provider.test.ts`) drives the flow with no network, proving the interface — not Paymob — is what the app depends on.

---

## Part B — Transaction Reconciliation

Reconciliation answers one question in three layers of increasing scope: **does what we recorded match what we received?** Layer (a) is internal arithmetic (do the tenders add up?), (b) is physical (is the cash actually in the drawer?), and (c) is external (did the bank actually pay us?). The daily close runs all three and produces one report.

### The three layers

- **(a) Order ↔ tender integrity** — pure DB integrity, needs nothing external. For every order in the window: `Σ tender.amount − Σ tender.changeAmount` must equal `orders.total` for a `paid` order (or be `< total` for `partially_paid`); **no orphan tenders** (an `order_payments` row whose order is missing or voided); and `clientPaymentId` unique per order (already enforced by the existing index — the run *verifies* it rather than assuming it). Tips are excluded from the order-total tie, consistent with the Sale & Tender rule that tips never enter the order total.
- **(b) Cash drawer per shift** — **depends on Spec 2.** Expected cash = `opening float + Σ cash tenders − Σ cash refunds/payouts` for the shift; counted cash comes from Spec 2's `cash_counts` (the blind close). `variance = counted − expected`; any non-zero variance is flagged as an exception with its magnitude. Until Spec 2 lands this layer reports "cash reconciliation unavailable (Spec 2 pending)" rather than producing a false zero.
- **(c) External settlement** — match the gateway's payout to what we think it owes us. `fetchSettlement` pulls the provider's settlement/payout lines into `settlement_batches` / `settlement_lines`; each line is matched to an `order_payments` row **by `processorTxnId`**. Every line resolves to one of: **matched** (line ↔ tender, amounts agree net of fee), **unmatched** (a payout line with no tender, or a captured tender with no payout — money moved that the system can't explain), or **fee** (the processor's cut — modeled explicitly, see below). Fees mean the payout is *smaller* than gross tenders; that gap must equal the sum of fee lines or it becomes an exception.

**Modeling processor fees.** A settlement line carries `grossMinor`, `feeMinor`, and `netMinor` (`gross − fee`). Reconciliation ties `order_payments.amount` to `grossMinor` (what the customer paid), records `feeMinor` as an expense the reporting layer (Spec 10) can sum, and checks that `Σ netMinor` equals the actual bank payout for the batch. A tender is only "settled" once its line is matched and the batch's net ties out.

### Data model

Four new tables (canonical roadmap names). All tenant-scoped, FORCE RLS. Settlement tables belong to the Payments namespace but are consumed here.

#### New: `settlement_batches`

One row per payout the gateway makes — the header for a group of lines.

| Column | Notes |
|---|---|
| `id`, `tenantId` | |
| `provider` | text — `"paymob"`. |
| `externalBatchId` | text — the provider's payout/batch id. Unique with `provider`. |
| `payoutDate` | date — when the bank credit landed. |
| `grossMinor` | bigint — sum of gross across lines, minor units. |
| `feeMinor` | bigint — total processor fees for the batch. |
| `netMinor` | bigint — actual expected bank credit (`gross − fee`). |
| `currency` | text. |
| `status` | text — `imported \| reconciled \| exceptions`. |
| `fetchedAt`, `createdAt` | |

#### New: `settlement_lines`

One row per transaction the payout claims to settle.

| Column | Notes |
|---|---|
| `id`, `tenantId`, `batchId` | → `settlement_batches`. |
| `processorTxnId` | text — **the match key** against `order_payments.processorTxnId`. Indexed. |
| `orderPaymentId` | uuid, nullable — set when matched. |
| `type` | text — `payment \| refund \| fee \| adjustment`. |
| `grossMinor`, `feeMinor`, `netMinor` | bigint — per-line money. |
| `matchStatus` | text — `matched \| unmatched \| fee_only`. |
| `createdAt` | |

#### New: `reconciliation_runs`

An immutable snapshot of one reconciliation. Re-running writes a **new** row.

| Column | Notes |
|---|---|
| `id`, `tenantId`, `branchId` | `branchId` nullable — a run may be tenant-wide or per-branch. |
| `businessDate` | date — the close day, computed in the **tenant timezone** (`tenants.timezone`, e.g. `Africa/Cairo`). |
| `kind` | text — `order_tender \| cash_drawer \| settlement \| daily_close`. A `daily_close` composes the other three. |
| `shiftId` | uuid, nullable — set for `cash_drawer` runs (Spec 2). |
| `expectedMinor`, `countedMinor`, `varianceMinor` | bigint — the headline numbers for the layer. |
| `channelBreakdown` | jsonb — per-channel (`web`/`pos`) and per-method (`cash`/`card`/`wallet`/`online`/`refund`) totals. |
| `status` | text — `balanced \| exceptions`. |
| `auditEventId` | uuid, nullable — the Spec 4 `audit_events` row this close was anchored into (see below). |
| `runByUserId` | uuid — who ran it. |
| `createdAt` | |

#### New: `reconciliation_exceptions`

The actionable output — everything that didn't tie out. This is what a manager works through.

| Column | Notes |
|---|---|
| `id`, `tenantId`, `runId` | → `reconciliation_runs`. |
| `layer` | text — `order_tender \| cash_drawer \| settlement`. |
| `code` | text — `orphan_tender \| tender_total_mismatch \| cash_variance \| unmatched_payout \| unsettled_tender \| amount_mismatch \| fee_gap`. |
| `orderId`, `orderPaymentId`, `settlementLineId` | uuid, nullable — whichever entities the exception points at. |
| `expectedMinor`, `actualMinor`, `deltaMinor` | bigint — the discrepancy. |
| `detail` | jsonb — human-readable context. |
| `resolvedByUserId`, `resolvedAt`, `resolutionNote` | nullable — an exception can be acknowledged/annotated, never deleted. |
| `createdAt` | |

### Daily close ("End of Day")

The capstone. For a given `businessDate` (bucketed in the **tenant timezone**, so a Cairo tenant's day runs midnight-to-midnight Africa/Cairo regardless of server UTC), the close:

1. Aggregates **all channels** — `web` and `pos` orders alike — for that business day.
2. Runs layer (a) over every order, layer (b) over each shift's drawer (Spec 2), and layer (c) over the day's settlement batches.
3. Reconciles **cash + card + online + refunds** into the `channelBreakdown`, netting refunds against gross.
4. Writes one `reconciliation_run` (`kind: daily_close`) plus any `reconciliation_exceptions`.
5. **Emits an audit event** (Spec 4's `recordAuditEvent`) capturing the run's totals and status; because that chain is hash-anchored, the daily close becomes **tamper-evident** — the `auditEventId` is stored back on the run. A later attempt to quietly alter a closed day breaks the chain the Spec 4 verifier walks.

### Authorization

- `reconciliation:manage` (owner + manager) — run a reconciliation, view runs, resolve/annotate exceptions.
- `reports:financial` (owner + manager) — view the money-bearing daily-close report (variance, fees, settlement). Per the roadmap this is deliberately **owner + manager**, not owner-only, so a branch manager can close their own day.
- `payments:manage` (from Part A) additionally gates re-triggering a `fetchSettlement` import.

All three are added to `src/server/rbac/permissions.ts`; the daily close reads across channels within the tenant's RLS scope via `withTenant`.

### API

Dashboard surface, all behind the permissions above.

- `POST /api/reconciliation/runs` — body `{ kind, businessDate, branchId?, shiftId? }`. Runs the layer(s) and returns the run + its exceptions. `reconciliation:manage`.
- `GET /api/reconciliation/runs?businessDate=…` — list runs for a day; `GET /api/reconciliation/runs/:id` — one run with exceptions and breakdown. `reports:financial`.
- `POST /api/reconciliation/exceptions/:id/resolve` — annotate/acknowledge. `reconciliation:manage`.
- `POST /api/settlement/import?provider=…` — trigger `fetchSettlement` for a date range → `settlement_batches` / `settlement_lines`. `payments:manage`. Also runnable on a schedule.
- `POST /api/reconciliation/daily-close` — the End-of-Day: runs all three layers, writes the `daily_close` run, and anchors it into the audit chain. `reports:financial`.

### Architecture — the three reconciliation layers

```
                         DAILY CLOSE  (businessDate, tenant tz: Africa/Cairo)
                                          │
        ┌─────────────────────────────────┼─────────────────────────────────┐
        ▼                                 ▼                                 ▼
 (a) ORDER ↔ TENDER            (b) CASH DRAWER / SHIFT           (c) EXTERNAL SETTLEMENT
     integrity                     ── depends on Spec 2 ──            ── gateway payout ──
        │                                 │                                 │
  orders ──┐                    opening float                       fetchSettlement()
  order_payments               + Σ cash tenders                            │
        │  Σ amount − change    − Σ cash refunds/payouts           settlement_batches
        │  == order.total       = expected                          settlement_lines
        │  no orphan tenders          │                                    │
        │  unique clientPaymentId  counted (cash_counts, Spec 2)    match by processorTxnId
        ▼                             ▼   variance = counted−exp    ── matched / unmatched / fee
   pass / mismatch              pass / variance flagged             net = gross − fee ties to payout
        │                             │                                    │
        └──────────────► reconciliation_exceptions ◄──────────────────────┘
                                      │
                          reconciliation_runs  (immutable snapshot)
                                      │
                          recordAuditEvent()  →  audit_events  (Spec 4, hash-anchored)
```

### Error handling / edge cases

- **Missing prerequisite (Spec 2):** the cash layer reports "unavailable", the run still completes with layers (a) and (c); the daily close is marked partial, never falsely "balanced".
- **Settlement arrives days later** (payouts lag sales): a tender is `captured` but `unsettled` for a window; that is normal, not an exception, until an aging threshold is crossed — then `unsettled_tender`.
- **Refund crossing a close boundary:** netted into whichever business day it settled in; the original day's close is not retroactively mutated (runs are immutable — a correcting run is issued instead).
- **Re-running a day:** always a new `reconciliation_run` row; the previous run and its audit anchor stand. History is append-only.
- **Rounding:** all internal math is in integer minor units (piastres) to avoid float drift; only display converts via `money()`. A ±1 minor-unit tie is not an exception; anything larger is.
- **Orphan tender** (tender with no live order): surfaced as `orphan_tender`, never silently dropped.
- **DST / timezone edges:** business-day bucketing uses the tenant timezone consistently on both write and read, so a day is never double-counted or split by a server-UTC boundary.

### Testing

- **Layer (a) (unit):** balanced order passes; a tender-total mismatch, an orphan tender, and a duplicate `clientPaymentId` each raise the right exception code; tips excluded from the tie.
- **Layer (b):** expected-cash formula against a fixture shift; a planted over/short produces a `cash_variance` of the right sign and magnitude; absent Spec 2 the layer degrades cleanly.
- **Layer (c):** a settlement batch matches by `processorTxnId`; an unmatched payout line and an unsettled tender each surface; fee lines reconcile so that `Σ net == payout`; a fee gap is caught.
- **Daily close (Vitest):** a fixture business day of mixed `web` + `pos`, cash + online + one refund reconciles to `balanced`; timezone bucketing places a 23:30 Cairo order in the right day; the close writes exactly one `daily_close` run and anchors an `audit_events` row whose hash chains onto the previous head.
- **Immutability:** re-running a day appends a new run and never mutates the prior one or its `auditEventId`.

---

## Roadmap

- **Prerequisite — Spec 2 (Shifts & Cash Drawer):** must land for Part B layer (b). Provides `cash_counts`, opening float, blind close, and populates `order_payments.shiftId` — which Part B's cash layer and per-shift `reconciliation_runs` read directly.
- **Prerequisite — Spec 3 (Refunds & Sales History):** must land for refund tenders to net correctly in the daily close and settlement math; also the caller of `gateway.refund()`.
- **Depends on — Spec 4 (Audit & Fingerprint Log):** the daily close anchors into `audit_events`; without Spec 4 the close still runs but is not hash-anchored (the `auditEventId` stays null).
- **Enables — Spec 10 (Cross-Channel Reporting):** the daily reconciliation summary, tenders/tips by method, and processor-fee totals modeled here feed the manager reports; `reports:financial` is shared between the two specs.
- **Later — additional gateways:** `TapGateway` / `CheckoutComGateway` (for `SA` tenants), `FawryGateway` (EG reference-pay), `StripeGateway` — each a new `PaymentGateway` implementation, no change to the reconciliation layers, which only ever depend on `processorTxnId` and the settlement contract.
- **Later — integrated POS card terminals:** promote POS `card` from record-only to a captured, gateway-backed tender via the same interface, folding POS card into layer (c) settlement alongside online payments.
- **Owner sign-off required (roadmap open questions #1, #4):** confirm **Paymob** as the first provider before implementation, and confirm whether any tenant runs a physical card terminal that should be integrated (else POS card stays record-only).

---

## Addendum — 2026-12-07: Part A as built (Paymob, merchant-owned accounts)

**Status:** Implementation addendum for issue #49, branch `feat/49-payment-gateway`. It supersedes Part A above where the two disagree. Part B (reconciliation) is untouched and still not built.

### A1. Decisions taken by the owner (not reopened here)

| Decision | Choice |
|---|---|
| Provider | Paymob first, behind `PaymentGateway`, mirroring `BillingProvider`. |
| Whose account | **Merchant-owned.** Each tenant connects its own Paymob account in the dashboard. ServeOS never holds merchant funds and takes no cut. |
| Credentials | Encrypted at rest. Never returned to the browser after saving, never logged, never in audit metadata or errors. |
| Existing methods | Cash and the offline methods (InstaPay, Vodafone Cash, mobile wallet, bank) keep working unchanged. POS card tenders stay record-only. |
| Plan gating | **None — all plans.** Neither this spec nor the roadmap names an entitlement for online payment, so `src/server/entitlements` is not touched. |

### A2. What was verified against Paymob's own documentation

Every rule the code depends on, with the page it was read from on 2026-12-07. Base for short links: `https://developers.paymob.com/paymob-docs/`. Anything not on a Paymob page is in the UNVERIFIED ledger (A9), not here.

| Rule | Source page |
|---|---|
| Create an intention: `POST https://accept.paymob.com/v1/intention/`, header `Authorization: Token <secret key>`, JSON body. `amount` is "expressed in cents"; `currency` "must match the currency of the selected Integration ID"; `payment_methods` is an array of integration ids (integers). `billing_data.first_name`, `last_name`, `email` are marked required (the documented 400 sample also requires `phone_number`). `items[].amount` must sum to `amount`. `special_reference` "returned in the transaction callback under merchant_order_id". `notification_url` receives a POST "after the transaction succeeds or fails". `redirection_url` is "Supported for Card and Wallet payment methods only". | `intention-apis/create-intention.md`, `getting-started/overview.md` (Egypt base URL `https://accept.paymob.com/`) |
| Intention 201 response carries `id`, `client_secret`, `intention_order_id`, `payment_keys[].order_id`, `status: "intended"`. | `intention-apis/create-intention.md` |
| Hosted checkout: `https://eg.checkout.paymob.com/?publicKey={public_key}&clientSecret={client_secret}` (Egypt). | `checkout-experiences/unified-checkout-redirection.md` |
| Keys: Secret Key and Public Key are per mode (test/live); "The API Key is the same for both environments"; integration ids exist per mode; the HMAC secret is shown on the API keys page and "Sub-users can't see the HMAC secret". Public key only in front-end code. | `need-help/setup-guides/getting-integration-credentials.md`, `need-help/faqs.md`, `ai-agent-skill.md` |
| Transaction processed callback: POST, JSON `{ "type": "TRANSACTION", "obj": { … } }`; `obj.order.id` is "Paymob order ID, which you'll mostly use to correlate … the order on your system, which you bound to the Paymob order ID while creating the intention". `obj` carries `id`, `pending`, `success`, `amount_cents`, `currency`, `is_auth`, `is_capture`, `is_voided`, `is_refunded`, `has_parent_transaction`, `integration_id`, `is_live`, `owner`, `source_data{pan,type,sub_type}`, `merchant_commission`, `refunded_amount_cents`. **`profile_id` is NOT in the documented field list** — it appears only in the browser-redirect sample URL (`…&profile_id=106&…`); see A9.13. | `webhook-callbacks-and-hmac/transaction-callbacks.md` |
| "Don't use the transaction response callback to update your order status" — the browser redirect is display only. | `webhook-callbacks-and-hmac/transaction-callbacks.md` |
| HMAC: concatenate, in this order and with no separator, `amount_cents, created_at, currency, error_occured, has_parent_transaction, obj.id, integration_id, is_3d_secure, is_auth, is_capture, is_refunded, is_standalone_payment, is_voided, order.id, owner, pending, source_data.pan, source_data.sub_type, source_data.type, success`; HMAC-SHA512 with the HMAC secret; compare with the `hmac` **query parameter**. Booleans render lowercase (`…EGPfalsefalse…`, from the page's own worked string). | `webhook-callbacks-and-hmac/hmac/hmac-transaction-callback.md` |
| Refund: `POST /api/acceptance/void_refund/refund`, `Authorization: Token <secret key>`, body `{transaction_id, amount_cents}`; partial refunds allowed "until the full amount is refunded"; over-refund → 400. A refund re-sends the parent transaction's callback with `is_refunded: true`. Refunds work for every method except Kiosk. | `manage-payment-apis/refund.md`, `payments-and-features/managing-payments/refund` |
| Void: `POST /api/acceptance/void_refund/void`, body `{transaction_id}`; card only; "before settlement … Mostly … same business day"; parent callback re-sent with `is_voided: true`. | `manage-payment-apis/void.md`, `payments-and-features/managing-payments/void.md` |
| Capture: `POST /api/acceptance/capture`, body `{transaction_id, amount_cents}`. | `manage-payment-apis/capture.md` |
| Auth token: `POST /api/auth/tokens` with `{api_key}` returns `token` and `profile{id,…}` — no payment is created. | `authentication-request-generate-auth-token-1.md` |
| Fees and settlement: no public settlement-report API (reports are dashboard CSV exports); fee fields (`accept_fees`, `settlement_amount_cents_int`, `is_settled`) are on the transaction-inquiry response, not on the callback. | `payments-and-features/core-features/transaction-inquiry-and-reports.md`, `transaction-inquiry-apis/transaction-inquiry/by-transaction-id.md` |
| Transaction inquiry by id: `GET api/acceptance/transactions/{transaction_id}`, "send a valid auth token as a Bearer Token" (the token from `POST /api/auth/tokens` with the API key). The documented 200 sample carries `id`, `success`, `pending`, `amount_cents`, `currency`, `is_live`, `is_auth`, `is_capture`, `is_voided`, `is_refunded`, `refunded_amount_cents`, `order{id, amount_cents, currency, payment_status, merchant{id}}`, `integration_id`, `owner`, `source_data`, `has_parent_transaction`, `parent_transaction`, `data{message,…}`, `accept_fees`, `is_settled`, `settlement_amount_cents_int`. No `profile_id`; no list of child/refund transactions. Paymob describes inquiry as for "manual checks" and "a fallback … in case a callback is missed"; it documents no rate limit. | `transaction-inquiry-apis/transaction-inquiry/by-transaction-id.md`, `payments-and-features/core-features/transaction-inquiry-and-reports.md` (read 2026-12-07) |
| Mobile wallets (Vodafone Cash, Orange Cash, e& money, WE Pay, bank wallets) are supported in Egypt and refundable (full and partial); void is card-only. | `payments-and-features/payment-methods/mobile-wallets-egy-ksa.md`, `payments-and-features/managing-payments/void.md` |

### A3. Final interface

`src/server/payments/gateway/types.ts`. A gateway instance is bound to ONE tenant's credentials — the merchant-owned model means there is no platform-wide Paymob client.

```ts
export interface PaymentGateway {
  readonly name: GatewayProvider;                       // "paymob" | "fake"
  createPayment(input: CreatePaymentInput): Promise<CreatedPayment>;
  capture(input: { processorTxnId: string; amountMinor: number }): Promise<GatewayActionResult>;
  refund(input: { processorTxnId: string; amountMinor: number }): Promise<GatewayActionResult>;
  void(input: { processorTxnId: string }): Promise<GatewayActionResult>;
  parseWebhook(raw: RawWebhook): ParsedWebhook;          // verifies; throws WebhookSignatureError
  fetchSettlement(range: { from: Date; to: Date }): Promise<SettlementBatch[]>;
  testConnection(): Promise<ConnectionTestResult>;
}
```

- `CreatePaymentInput = { reference, amountMinor, currency, method: "card" | "wallet", payer: { firstName, lastName, email, phone }, items, notificationUrl, returnUrl, expiresInSeconds }`. `CreatedPayment = { gatewayOrderId, intentionId, checkoutUrl }`.
- `GatewayActionResult` is a discriminated union: `{ outcome: "succeeded", processorTxnId }`, `{ outcome: "declined", reason }` (the gateway answered and refused — nothing moved), `{ outcome: "unknown", reason }` (timeout / 5xx / unparseable — money MAY have moved). The three-way split is the point: only `succeeded` is ever recorded, and `unknown` is never retried automatically.
- All HTTP goes through `GatewayTransport { send(req): Promise<{ status, body }> }`. Production uses a `fetch` transport with a timeout; tests use a fake transport. `PaymobGateway` never imports `fetch`.
- `fetchSettlement` on Paymob throws `GatewaySettlementUnsupportedError`: Paymob documents no settlement API (A2). Reconciliation (Part B) stays unbuilt.
- `FakeGateway` implements the same interface with no network: deterministic ids, a signer for test webhooks, and configurable refund/void outcomes.

### A4. Data model (as built)

Canonical names from the roadmap are kept. Two tables are added that the original Part A did not name, each for a reason stated below.

**`payment_method` enum (orders)** gains `card` and `wallet`. **`pos_tender_method`** gains `wallet` (the POS UI still offers only cash/card/other — it lists its methods explicitly). **`refund_method`** gains `wallet`. Adding enum values is additive; nothing that reads them today changes.

**`order_payments`** (extended): `gateway_provider text null`, `processor_txn_id text null` (indexed), `status text null` (`captured | voided` for gateway rows; null = a POS/cash tender, implicitly settled), `processor_meta jsonb null` (Paymob order id, integration id, source type/sub-type, last-4, `is_live`, raw `merchant_commission` — uninterpreted), and `taken_by_user_id` becomes **nullable** (an online payment has no cashier). A gateway row is written **only when the payment succeeded**; there is never a `pending` tender, so every existing `Σ order_payments.amount` (refund ceiling, X/Z reports, sales history) stays correct without a status filter. Unique `(gateway_provider, processor_txn_id)` where not null: one Paymob transaction can never be two tenders.

**`refund_payments`** (extended): `gateway_provider`, `processor_txn_id` nullable — the refund transaction id Paymob returns, which settlement matching needs.

**`payment_gateway_configs`** (new, tenant-scoped, FORCE RLS) — one per tenant per provider: `mode (test|live)`, `merchant_account_id` (Paymob `profile.id`, learned from the auth-token call, never typed by the merchant), `public_key` (public by Paymob's definition), `card_integration_id`, `wallet_integration_id`, `credentials_ciphertext` (AES-256-GCM of `{secretKey, apiKey, hmacSecret}`, AAD = `tenantId|provider`, key version prefix), `enabled`, `payment_window_minutes` (default 30, 10–120), `last_tested_at`, `last_test_ok`, `connected_by_user_id`, timestamps.

**`payment_gateway_accounts`** (new, **control-plane, no RLS** — same pattern as `whatsapp_accounts`): `(provider, merchant_account_id) → tenant_id`, unique. It exists because a webhook carries no tenant, and FORCE RLS makes the config table unreadable until the tenant is known. It holds no secret.

**`payment_attempts`** (new, tenant-scoped, FORCE RLS) — one row per intention created: `order_id`, `provider`, `method`, `amount` (numeric), `amount_minor`, `currency`, `gateway_order_id` (Paymob order id — **unique per provider**, the HMAC-covered correlation key), `intention_id`, `payer_email` (payment processing only — see its JSDoc), `status (created|succeeded|failed|expired)`, `processor_txn_id`, `failure_reason`, timestamps. Needed because `order_payments` must never hold an unconfirmed row (above) and retry creates a new intention per attempt.

**`payment_gateway_events`** (new, tenant-scoped, FORCE RLS, append-only): `provider`, `event_key` (`obj.id` + `:` + received hmac — the same transaction in the same state is the same event; a later refund/void state of it is a new one), `processor_txn_id`, `gateway_order_id`, `order_id`, `kind (payment|reversal|child|unknown)`, `signature_valid`, `outcome` (`applied | duplicate | ignored | flagged:<code>`), `raw_payload jsonb` (the verbatim JSON plus the `hmac` query value), `processed_at`, `created_at`. Unique `(tenant_id, provider, event_key)`.

**`gateway_refund_attempts`** (new, tenant-scoped, FORCE RLS): `order_id`, `client_refund_id` (unique per order), `amount`, `amount_minor`, `kind (refund|void)`, `status (requested|confirmed|recorded|declined|unknown)`, `processor_txn_id` (of the refund), `refund_id` (once recorded), `failure_reason`, `requested_by_user_id`. It is the reservation that keeps two concurrent refunds from both reaching Paymob, and the durable record of a refund whose outcome is unknown.

**`orders`** (extended): `payment_due_at timestamptz null` — set only for card/wallet orders.

Added by the review fixes (§A14, migration `0063`): `payment_attempts.mode`, `.expires_at`, `.checkout_url`; `gateway_refund_attempts.request` (jsonb), `.resolved_by_user_id`, `.resolved_at`, status `released`; `payment_gateway_accounts.disconnected_at`; `payment_gateway_events.verification_attempts`, outcome `unverified`.

### A5. Payment state machine

Order-level, for `payment_method in (card, wallet)` only — every other order is untouched.

```
placeOrder ──► status=pending, payment_status=unpaid, payment_due_at=now+window, stock deducted (held)
   │
   ├─ startPayment ─► payment_attempts(created) ─► redirect to Paymob
   │      ▲  retry (same order, new intention) while unpaid and before payment_due_at, max 5 attempts
   │
   ├─ webhook success, amount+currency match, order not cancelled
   │      ─► payment_status=paid, order_payments row (captured), attempt succeeded, audit payment.gateway_captured
   │
   ├─ webhook declined ─► attempt failed (order stays unpaid; retry allowed)
   │
   └─ payment_due_at passed, still unpaid ─► status=cancelled, cancel_reason=payment_expired,
          stock reversed, open attempts expired, audit order.payment_expired
```

- While a card/wallet order is unpaid, the dashboard may only cancel or reject it — confirming or preparing an order nobody has paid for is refused (`PaymentNotVerifiedError`, as for offline methods awaiting review).
- `payment_status` keeps its existing values. A pending gateway order is `unpaid` and an expired one is `cancelled`, so the fiscal sweep (`reconcileMissingReceipts`, which skips `unpaid` and `cancelled`) never files a receipt for an unpaid or expired order and adopts a paid one exactly as it adopts any paid web order today. That sweep IS today's paid-order fiscal path for web orders (`finalize.ts`); nothing new triggers fiscal documents.
- A paid gateway order then follows the normal order lifecycle; the merchant accepts it as any other.

### A6. Webhook rules

Route: `POST /api/payments/webhook/paymob`. In order:

1. Body ≤ 64 KB, JSON, `type === "TRANSACTION"`, `obj` present, `hmac` query parameter is 128 hex chars — else 400 with no database work.
2. Tenant: `obj.profile_id` → `payment_gateway_accounts`. Unknown account → 200 `{ignored}` (logged without payload; nothing stored, so junk costs one indexed read).
3. Signature: HMAC-SHA512 over the documented fields with **that tenant's** HMAC secret, compared with `crypto.timingSafeEqual` on equal-length buffers. A forged `profile_id` cannot pass, because the attacker lacks the target tenant's secret; `profile_id` itself is not in the signed string, which is why one Paymob account may be connected to only one tenant (unique index). Invalid → stored with `signature_valid=false` (capped at 50 rows per tenant per hour, then dropped), never acted on, 401.
4. Idempotency: insert into `payment_gateway_events` on `(tenant, provider, event_key)`; a conflict is a duplicate → 200, nothing else happens.
5. Order: `obj.order.id` (HMAC-covered) → `payment_attempts.gateway_order_id`. `merchant_order_id` / `special_reference` is NOT used to resolve — it is outside the signed string.
6. Apply in one transaction, with the order row locked (`FOR UPDATE`):
   - success, not pending, no parent, not voided/refunded, not auth-only → checks below, then mark paid.
   - `amount_cents ≠ attempt.amount_minor`, or `≠` the order total in minor units, or currency differs → **flagged `amount_mismatch`**, not paid.
   - order cancelled/rejected (e.g. expired) → **flagged `paid_after_cancel`**: money moved, order not revived, owner notified to refund.
   - order already paid by a different transaction → **flagged `duplicate_payment`**, owner notified.
   - `is_live=false` while the connection is `live` → **flagged `test_payment_on_live`**, not paid.
   - `is_auth=true` (auth-only integration) → **flagged `authorized_not_captured`**, not paid.
   - unknown `order.id` → **flagged `unknown_order`**.
   - declined → attempt `failed`; nothing else.
   - pending, child transactions and reversal (`is_refunded` / `is_voided`) updates → stored, `ignored` (refunds are recorded from the refund API's own answer, A7).
7. Return 200 for everything stored (including flags), so Paymob has no reason to retry a decided event.

Flags write an audit event (`payment.gateway_flagged`) and an in-app `system_alert` to owners. A flag never changes money state.

### A7. Refund, void, failure and retry rules

- `refundOrder()` wraps the existing `issueRefund`. An order with no gateway tender goes straight to `issueRefund`, unchanged. An order with one goes through the gateway: refund payments must be `card`/`wallet` (cash or store credit against an online payment is refused with a clear message — the money goes back where it came from).
- Sequence: (1) one transaction, order row locked: validate the ceiling against **recorded refunds plus in-flight reservations**, insert `gateway_refund_attempts(requested)`; (2) call the gateway **outside** any transaction; (3) `succeeded` → attempt `confirmed`, then `issueRefund` with `clientRefundId` = the attempt's id and a refund payment carrying the gateway refund's transaction id → attempt `recorded`. (4) `declined` → attempt `declined`, nothing recorded, error shown with Paymob's reason. (5) `unknown` → attempt `unknown`, nothing recorded, the reservation stays held, and the merchant is told to check the Paymob dashboard before retrying. An `unknown` attempt is never retried automatically: a refund is not safe to repeat.
- A crash between (3)'s two writes leaves a `confirmed` attempt; re-submitting the same refund (same `clientRefundId`) finishes recording without calling Paymob again.
- Void: only for a card payment and only as a full reversal; recorded as a full refund (so every refund ceiling and report stays a sum), with the tender's `status` set to `voided`. Paymob documents that a void is only possible before settlement, so a declined void says "refund instead".
- Payment start failure (Paymob down, bad credentials) leaves the order unpaid with its stock held; the shopper lands on the order page with a "Pay now" retry; expiry still applies.

### A8. Security

- Credentials: AES-256-GCM, 32-byte key from `PAYMENT_CREDENTIALS_KEY` (base64), random 12-byte IV, AAD bound to tenant and provider so ciphertext copied to another tenant's row does not decrypt. Without the key, connecting is refused and gateway methods are not offered.
- The browser never receives a secret: the settings page shows only mode, merchant account id, public key, integration ids and test status. Errors from Paymob are reduced to an HTTP status and a fixed code before logging.
- Return URL: built on the server from the tenant's own storefront host and the order's status token (`buildTenantUrl`); nothing from the request decides it. The checkout URL the gateway returns is checked against Paymob's checkout host before the browser is sent to it.
- Webhook flood: size cap and shape check before any database read; one indexed read for an unknown account; the invalid-signature store is capped per tenant per hour.

### A9. UNVERIFIED ledger

Not confirmed on a Paymob page. Each needs a real test-mode run with the owner's Paymob test account.

1. **Hosted checkout host.** The docs page gives `eg.checkout.paymob.com`; Paymob's official GitHub skill gives `accept.paymob.com/unifiedcheckout/`. The code uses the docs page; both hosts are on the allowlist.
2. **Null fields in the HMAC string.** How a null `source_data.pan` / `sub_type` (some wallet callbacks) is rendered is undocumented. The code renders null/undefined as the empty string.
3. **Webhook retries.** Paymob documents no retry policy or schedule and no source IP list. The design assumes duplicates and missed callbacks are both possible.
4. **`expiration`** on the intention has no description. It is sent as the seconds left in the payment window; whether Paymob enforces it is unknown, which is why a payment after expiry is handled (`paid_after_cancel`).
5. **Whether the intention's `notification_url` overrides** the integration's dashboard "Webhook URL". The settings page tells the merchant to set the integration's webhook URL as well.
6. **Key prefixes** (`egy_sk_test_…`, `…_live_…`) are seen only in samples. The credentials page says only that live keys show an "sk live prefix" and that keys are mode-specific; it gives no rule to read the mode from a key. The code does NOT infer test/live from the keys: a test-mode connection is never offered to shoppers (A14.4), and every payment's `is_live` comes from the transaction inquiry (A14.5).
7. **`billing_data.email` for guests.** Required by Paymob; the checkout asks for it when card/wallet is chosen. Whether Paymob emails the payer is not documented.
8. **Wallet integration id.** That wallets use their own integration id in `payment_methods` is implied by the wallet page, not stated.
9. **`merchant_commission`** semantics are not documented; it is stored raw and not interpreted.
10. **Refund response shape**: success is read from the response's `success` field (sample); a 2xx with `success:false` is treated as declined.
11. **Secret-key validity cannot be tested without moving money or creating an intention.** "Test connection" verifies the API key (auth token, read-only) and learns the merchant account id; the secret key and HMAC secret are proven by the first real payment.
12. **Mode of a payment**: `is_live` is read from the transaction INQUIRY (A14.5), never from the callback; its absence is treated as not-live. It is outside the callback's signed string.
13. **`profile_id` in the server callback is undocumented.** Routing a callback to its tenant depends on it (A6.2): it is in the redirect sample URL only, not in the processed-callback field list. If Paymob's server callback does not carry it, every callback is `ignored` as an unknown account and no payment is ever applied — the first real test-mode payment proves or disproves it. Fallback if it is missing: route by `obj.order.id` against `payment_attempts.gateway_order_id` across tenants (control-plane lookup), not implemented.
14. **Transaction inquiry details.** The base URL is not on the page (the Egypt base `https://accept.paymob.com/` is assumed, as for every other endpoint); the auth token's lifetime is undocumented (a fresh token is requested per inquiry); whether an inquiry for another merchant's transaction answers 404 or 403 is undocumented (only 404 is read as "not found"; anything else is "unreachable, retry"); `order.merchant.id` is not asserted equal to `profile.id`; and whether `refunded_amount_cents` counts a void is undocumented (a void is resolved by `is_voided` instead).
15. **Webhook retries** (see 3) matter more now: a callback answered 429 by the per-account rate limit (A14.9) is only seen again if Paymob retries.

### A10. What is deliberately not built

Reconciliation (Part B), **settlement tables and settlement import (deferred: Paymob documents no settlement API, A2; the data settlement matching will need is stored now, A11)**, integrated POS terminals, auth/capture checkout flows (the `capture` primitive exists; an auth-only payment is flagged, not captured), installments, saved cards, and automatic refund of a `paid_after_cancel` or `duplicate_payment` (flagged for the owner, who decides). A paid order that the STORE cancels or rejects IS refunded automatically (A14.2) — that is the store's own decision, unlike a payment that arrives for an order already closed.

### A11. What settlement matching will find (stored, not reconciled)

| Fact | Where |
|---|---|
| Paymob transaction id of every captured online payment | `order_payments.processor_txn_id` (unique per provider) |
| Paymob order id, integration id, source type / sub-type, last 4, `is_live`, raw `merchant_commission` | `order_payments.processor_meta` |
| Paymob transaction id of every refund / void it confirmed | `refund_payments.processor_txn_id` (indexed per provider), plus `gateway_refund_attempts` |
| Every callback verbatim, including fields not interpreted today | `payment_gateway_events.raw_payload` |

Fees are NOT stored as a number: Paymob's callback does not carry them (they are on the transaction-inquiry response — §A2) and `merchant_commission` is undocumented. Part B's settlement import is where fees enter.

### A12. Plan gating

None. Neither this spec nor the roadmap ties online payment to a plan, so `src/server/entitlements` is not touched: every plan can connect its own Paymob account. Online orders still pass `placeOrder`'s existing `online_ordering` feature check, exactly as cash web orders do.

### A13. Environment and operations

| Name | Where | Purpose |
|---|---|---|
| `PAYMENT_CREDENTIALS_KEY` | Vercel env (prod, QA) | base64 of 32 random bytes (`openssl rand -base64 32`). Seals merchant gateway keys. Without it, connecting is refused and checkout offers no online method. Losing or changing it makes every stored connection unreadable (merchants reconnect). |
| `PAYMENT_GATEWAY_FAKE` | local dev / e2e only | `1` enables the fake provider and `/api/payments/fake-checkout`. Ignored when `NODE_ENV=production`. |
| `PAYMENTS_WORKER_URL` | GitHub repo variable | `https://<prod host>/api/payments/worker`, called every 15 min by `.github/workflows/payments-worker.yml` with the existing `CRON_SECRET`. |
| `ROOT_DOMAIN` | existing | Builds the webhook URL (`https://<ROOT_DOMAIN>/api/payments/webhook/paymob`) and each order's return URL. |

### A14. Security review fixes (2026-12-07)

An independent review of the first build found money-losing paths. What changed, by finding:

1. **Refund validated before money moves.** `refundOrder`'s gateway path runs every check `issueRefund` would (reason code, kind, methods and amounts; order state, branch; ceiling, line ownership and quantities, a partial refund's lines equal to its payments) through the same functions (`checkRefundRequest`, `lockRefundableOrder`, `checkRefundAgainstOrder` in `pos/refund.ts`) BEFORE the gateway call, under the order's row lock. The validated request (with the resolved authorizer) is stored on `gateway_refund_attempts.request` and recorded verbatim after the gateway confirms, under the attempt's id as `clientRefundId` (A7). A resubmission replays the stored request: no re-validation of the new body, no second authorization (a spent manager grant is not asked for again), no second gateway call. One gateway refund may be open per order (`requested`, `unknown` or `confirmed`-not-recorded).
2. **Cancel or reject after payment refunds it.** `transitionStatus` to `cancelled`/`rejected` on an order with a captured gateway tender refunds the remaining paid amount through the gateway after the cancel commits, authorized by the user who cancelled. If the gateway declines, does not answer or is disconnected: the order stays cancelled, `payment.gateway_cancel_refund_failed` is audited, owners get a critical in-app alert, and the dashboard keeps the refund form open for that order. A shopper cannot self-cancel an online order once its payment is confirmed or an attempt may be in flight (`OnlinePaymentNotCancellableError`).
3. **Expiry grace.** `PAYMENT_GRACE_MS` = **15 minutes after the attempt's gateway window ends** (`timing.ts`). The gateway window (`expiration` sent to Paymob, stored as `payment_attempts.expires_at`) ends `GATEWAY_WINDOW_MARGIN_MS` = 2 minutes before `payment_due_at`; no payment starts with under a minute of window left. An order is expired only past its deadline AND with no `created` attempt inside its window + grace AND no `unverified` success callback. Triggers: the payments worker, and the order's own page/status poll (which therefore only ever shows "expired" past the grace, and "confirming" during it). Another shopper's `placeOrder` no longer expires anything.
4. **Test mode is not offered to shoppers.** Checkout, `placeOrder` and `startOrderPayment` offer a test-mode connection only to the owner's preview: a 30-minute HMAC token (key derived from `PAYMENT_CREDENTIALS_KEY`) minted and audited from Settings → Online payments (`payment_gateway.preview_started`) and set as a host-only cookie by `/api/payments/preview` on the store's host. Each attempt records the connection mode (`payment_attempts.mode`); a not-live payment pays only a `test` attempt, and never on a live connection (`test_payment_on_live`).
5. **Every would-be-paid callback is confirmed with the transaction inquiry** (`PaymentGateway.inquireTransaction`; Paymob: auth token, then `GET /api/acceptance/transactions/{id}` with it as Bearer — A2). The inquiry's amount, currency, success, pending, live and auth flags decide; a different order id, a failed, reversed or unknown transaction is flagged `verification_failed`. No answer, or still pending at Paymob: the event is stored `unverified`, the attempt stays open, the order is not expired, and the payments worker asks again each run (owner alerted after 4 tries, flagged after 72 hours).
6. **Unknown refunds are settled.** The payments worker inquires the ORIGINAL payment of each `unknown` attempt: `refunded_amount_cents` ≥ recorded + this attempt → recorded from the stored request; ≤ recorded and the attempt older than 10 minutes → `released` (no longer blocks the order); otherwise left. A void is settled by `is_voided`. The owner (`payments:manage`) can mark one refunded / not refunded on the order page, audited `payment.gateway_refund_resolved`. The order page lists unsettled gateway refunds; an unknown outcome raises an in-app alert.
7. **One payable session per order.** An open attempt with the same amount, currency and mode and at least a minute of window is returned as is (`payment_attempts.checkout_url`); a start still talking to the gateway from another tab (< 30 s, no answer yet) is refused with `starting`.
8. **Callbacks after a disconnect.** Disconnect marks `payment_gateway_accounts.disconnected_at` instead of deleting the row. A success callback matching an OPEN attempt of that tenant is stored `unverified` (kind `after_disconnect`, capped at 5 per order), audited and alerted once; it holds the order from expiring. Reconnecting the same account lets the worker verify it (signature with the new keys, then inquiry) and apply it. Anything else stores nothing.
9. **Smaller fixes.** Webhook: 120 callbacks per claimed account per minute per server instance, checked before any database read (429 beyond). `CRON_SECRET` compared in constant time. `wallet` in sales-by-payment-method. A concurrent `connectGateway` race returns `GatewayAccountInUseError`.
10. **Recorded, not changed:** routing depends on the undocumented `profile_id` (A9.13); settlement tables stay deferred (A10).


---

## Addendum — 2026-12-09: Part B as built (reconciliation, issue #50)

**Status:** Implementation addendum for issue #50, branch `feat/50-reconciliation` (stacked on `feat/232-deposits-payment-rules`). It supersedes Part B above where the two disagree. Plan: `docs/moai/plans/2026-12-09-reconciliation.md`.

### B1. What is built now

| Piece | As built |
|---|---|
| Module | `src/server/reconciliation/` behind `index.ts`. It **reads** orders, tenders, refunds, shifts, counts, movements and gateway rows, and **writes only its own tables** (`reconciliation_runs`, `reconciliation_exceptions`, `settlement_batches`, `settlement_lines`). It never changes an order, payment, refund or shift. |
| Layer (a) | Order ↔ tender integrity for one business day (§B3). |
| Layer (b) | Cash drawer per shift closed that day (§B4). |
| Layer (c) | Settlement import through `PaymentGateway.fetchSettlement` and matching by `processorTxnId` (§B5). Works end to end with `FakeGateway`; Paymob still answers `GatewaySettlementUnsupportedError` (§B8). |
| Daily close | One run per tenant per business day, closed by an owner or manager, anchored into the audit chain (§B6). Scheduled hourly for "yesterday in the tenant's time zone"; runnable on demand. |
| Dashboard | `/dashboard/reconciliation` (`reconciliation:manage`): summary, exceptions with links, resolve-with-note, close the day. The financial analytics "Daily reconciliation" table reads real runs. |

### B2. Conventions every layer follows

- **Money** is converted once, on the way in, from the stored 2-dp `numeric` strings to **integer minor units** (`toMinor`, exact string arithmetic, signed); all comparisons are integer. Display converts back. A tie within **±1 minor unit** is not an exception (Part B rule above, kept).
- **Business day** = `[local midnight, next local midnight)` in `tenants.timezone`, computed by Postgres (`(date::timestamp) AT TIME ZONE tz`), so DST days are 23 or 25 hours and never split.
- **What belongs to a day.** Money totals (by channel and method, refunds, outside the till, fees) count only rows **created within the day**, so a day's takings never move. An order's tie is judged on its **current** state (all its tenders and refunds, its current payment status — payment status has no history), so re-running an open past day reflects what has happened since; a closed day never changes (§B6). A day that has not ended may be run (provisional) but cannot be closed.
- **Exceptions** carry a `layer`, a `type`, a signed `amount_minor` (actual − expected), `expected_minor`/`actual_minor` where they apply, and links (`order_id`, `order_payment_id`, `refund_id`, `shift_id`, `settlement_line_id`, `detail`). Links are plain uuids, not foreign keys: reconciliation history must outlive a deleted demo order.

### B3. Layer (a) — decisions

Scope: every order **placed** in the day, plus every order with a tender or refund **created** in the day (a late balance or a refund of an older order is checked on the day it happened). Tender amounts are already net of change (`amount = tendered − change`); the layer also checks that identity.

| Check | Exception type |
|---|---|
| `paid` order: Σ tenders ≠ total | `underpaid` / `overpaid` |
| `partially_paid`: Σ tenders must be > 0 and < total; a deposit order must hold at least its deposit. The rest is a **balance due**, reported, not an exception. | `partial_payment_invalid`; `completed_with_balance_due` if the order is `completed` |
| `unpaid` / `pending_verification` holding tenders | `payment_status_mismatch` |
| `paid` with no tender where one must exist (POS sale, card/wallet order, deposit order) | `paid_without_tender` |
| Cash tender: `tendered − change ≠ amount` | `change_mismatch` |
| Refund: Σ refund tenders ≠ refund header | `refund_tender_mismatch` |
| Refunds exceed what was paid, in total or **per source** (gateway vs by hand, §5 of the deposits design) | `over_refunded`, `refund_source_exceeds_paid` |
| `refunded` order still holding net money | `payment_status_mismatch` |
| Cancelled/rejected order still holding money (paid − refunded > 0) | `refund_due_on_cancelled` |
| Same `clientPaymentId` on two tenders of the tenant | `duplicate_client_payment_id` |
| Same `processorTxnId` on two tenders (any provider, including a null one the unique index cannot catch), or on two refund tenders | `duplicate_processor_txn_id` |
| Gateway money with no tender: a `succeeded` attempt whose transaction is no tender; a webhook stored `flagged:*` (amount mismatch, paid after cancel, duplicate payment…); a gateway refund left `unknown` or `confirmed`-not-recorded | `orphan_gateway_payment`, `gateway_flagged_payment`, `gateway_refund_unrecorded` |

**Decision — web orders paid "by status".** A web/WhatsApp cash or offline-proof order marked paid has, by today's design, no tender (`markPaid`, offline confirm of a non-deposit order). Raising an exception for each would make every such store's day permanently unbalanced, so these are **reported** (count and total, by method, in the run's totals as `paidWithoutTenderRecord`) and not raised. Raised only where a tender must exist (table above).

### B4. Layer (b) — decisions

- Scope: shifts **closed** in the day; a shift opened before the end of the day and still open at the cut-off raises `shift_not_closed`.
- Expected cash = `computeExpectedCash` from `pos/shift-math.ts`, called on **integer minor units** (the formula is linear, so it is exact): opening float + cash tenders on the shift − **cash refunds on the shift** (`refunds.shift_id`) + pay-ins − pay-outs − safe drops. Counted = the shift's closing count. Variance = `computeVariance(counted, expected)`; `isVarianceFlagged` against the merchant's existing **`shiftPolicy.varianceThreshold`** (Settings, the same tolerance the till uses) raises `cash_variance`.
- **Finding, not changed:** the till's own `gatherShift` passes `cashRefunds: 0`, so a Z-report's stored expected ignores cash refunds paid from the drawer. Reconciliation subtracts them; where the two differ the shift row carries `posExpectedMinor` beside the reconciled figure so the manager sees why. POS behaviour is untouched (out of scope for #50).
- **Outside the till.** Tenders with `collected_via` (dashboard balances: courier, bank transfer, card terminal, other) and cash refunds with no shift are reported in their own totals and never enter a drawer. A POS cash tender with no shift raises `cash_tender_without_shift`; a `collected_via` tender that names a shift raises `outside_till_tender_in_shift`; a tender naming a shift that does not exist raises `unknown_shift_reference`.

### B5. Layer (c) — decisions

- `SettlementBatch` gains optional `lines[].type` (`payment | refund | fee | adjustment`, default `payment`) and `reportedNetMinor` (the bank credit the provider reports). Line money is **signed**: a refund line's gross is negative; `net = gross − fee` per line.
- Import: `importSettlement` stores each batch once per `(tenant, provider, external_batch_id)` (re-import is a no-op) with its lines, and matches each line at import time: payment lines to `order_payments` by `(gateway_provider, processor_txn_id)`, refund lines to `refund_payments`. Audited `settlement.imported`.
- Exceptions for the batches paid out on the day: `settlement_unmatched_in_serveos` (no tender), `settlement_amount_mismatch` (gross ≠ tender), `settlement_fee_gap` (gross − fee ≠ net), `settlement_batch_net_mismatch` (Σ line net ≠ reported net), `duplicate_settlement_line`. Fees are summed into the run's `fees_minor`.
- **Unmatched at the gateway:** a captured gateway tender is "awaiting settlement" (counted, not raised) until `SETTLEMENT_LAG_DAYS` (7) have passed; the run for day D raises `unsettled_tender` for gateway tenders of day D − 7 that no settlement line names. Paymob's real payout timing is UNVERIFIED, hence a constant.
- No gateway connected and no gateway tenders → layer `not_applicable`. Provider without a settlement API (Paymob today) → layer `unavailable` with the reason, and the run cannot read as balanced on that layer.

### B6. Daily close — decisions

- **Runs.** `reconciliation_runs` row per execution: `business_date`, `timezone`, `window_start/end`, `kind` (`daily_close | correction`), `status` (`open | superseded | closed`), per-layer status, headline numbers (`expected_cash_minor`, `counted_cash_minor`, `variance_minor`, `matched_lines`, `unmatched_lines`, `fees_minor`, `exception_count`) and `totals` (by channel and method, refunds by method, outside-the-till, drawer rows, settlement summary). Re-running an **open** day marks the previous open run `superseded` and writes a new one; a resolution on an identical exception (same fingerprint: type + links) is carried forward with its note.
- **Closing** needs `reconciliation:manage`, a day that has ended, and every exception resolved with a note. It computes a SHA-256 **digest** over the canonical run snapshot and its exceptions (with resolutions), writes `reconciliation.day_closed` into the tenant's hash chain (`recordAuditEvent`) with the digest in its metadata, and stores the audit event's id, seq and entry hash on the run. `verifyRunDigest` recomputes it.
- **Immutable.** A Postgres trigger refuses any UPDATE to a `closed` run or to an exception of a closed run. After a close, running the day again creates a `correction` run that references the closed one and must carry a reason; it is reviewed and closed the same way. One closed `daily_close` per tenant per day (partial unique index).
- **Schedule.** `GET /api/reconciliation/worker` (bearer `CRON_SECRET`, as the payments worker), called hourly by `.github/workflows/reconciliation-worker.yml`: for every live (active or trial) tenant it runs "yesterday in the tenant's time zone" if that day has no run yet, or only a provisional one taken before the day ended. Scheduled runs are never closed automatically.
- **Audit.** `reconciliation.run_created`, `reconciliation.exception_resolved`, `reconciliation.day_closed`, `settlement.imported`; the files are on the audit coverage list.

### B7. Out of scope (this issue)

Changing POS drawer math (`cashRefunds: 0`, §B4); a Paymob settlement adapter (no documented API, §B8); CSV upload of a Paymob dashboard export; per-branch runs (runs are tenant-wide, drawer rows carry the branch); courier cash-on-delivery settlement; ETA/fiscal reconciliation; automatic correction of anything (reconciliation only reports).

### B8. Paymob settlement — what the documentation confirms (read 2026-12-08)

- **Confirmed:** Paymob's public docs describe dashboard reports: "generate reports for transactions and transfers", date range "within one month", downloaded as "a CSV file" (`payments-and-features/core-features/transaction-inquiry-and-reports.md`). The transaction inquiry response (`transaction-inquiry-apis/transaction-inquiry/by-transaction-id.md`) carries `accept_fees`, `is_settled`, `settlement_amount_cents_int` in its sample, with no field descriptions.
- **Not found / UNVERIFIED:** any settlement or payout API; the CSV's columns; payout timing (T+N); the meaning of `accept_fees` and `settlement_amount_cents_int`. Paymob's AI-agent page mentions an MCP server that can "request settlements", with no endpoint or schema. So `PaymobGateway.fetchSettlement` keeps throwing `GatewaySettlementUnsupportedError`, and layer (c) is proven only against `FakeGateway`.
