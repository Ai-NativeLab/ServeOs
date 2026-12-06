# ServeOS — Core POS & Operations Roadmap

**Date:** 2026-12-07
**Status:** Draft — pending review
**Owner:** Platform / AI-NATIVE-LAB
**Scope:** The full sequence of specs that take ServeOS from "a register that takes sales" to a full operations platform: tamper-evident auditing, online payments, transaction reconciliation, inventory with recipe-level deduction, purchasing, and cross-channel reporting — across **both** the POS (Electron) and the online storefront.

This is the first cross-namespace index in `docs/`. Every feature still gets its own paired
design spec (`docs/<ns>/specs/YYYY-MM-DD-<slug>-design.md`) and implementation plan
(`docs/<ns>/plans/YYYY-MM-DD-<slug>.md`). This file is the map that sequences them and
locks the decisions they share. **When a spec and this file disagree on a name or a
sequence number, this file wins** until the spec is approved and updates it.

**Changelog:** 2026-12-07 — "Where we are today", the implementation-state column of the decisions table, the State column of the sequence table, the dependency graph and the POS backlog were re-derived from the code on `main` (commit `dee83e9`, migrations `0000`–`0055`). Decisions and canonical names are unchanged; "as built" notes mark where the code differs from the plan. First written 2026-07-24.

The forward programme (what comes after the specs below) is not in this file; it is proposed in `docs/moai/specs/2026-12-06-easyorders-parity-and-roadmap-status-design.md`.

---

## Where we are today (ground truth)

Checked against `main` on 2026-12-07. Each line names the file it was read from.

- **Money math** lives in exactly one module — `src/lib/order-totals.ts` — and is persisted as `numeric` strings via `money(n)` (`src/server/ordering/service.ts:172`). The Next server imports it (`placeOrder`, the WhatsApp runner, refund VAT, the fiscal document builder) and so does the Electron POS (`apps/pos/src/order/cart.ts`).
- **Tenancy** is enforced by Postgres RLS through `withTenant(tenantId, tx => …)` (`src/db/with-tenant.ts`). 57 of the 77 tables have `ENABLE` + `FORCE ROW LEVEL SECURITY`; the 20 control-plane tables (`users`, `pos_devices`, `pos_order_receipts`, platform `audit_logs`, …) intentionally have none (`docs/database/tables.md`).
- **Orders** — one `placeOrder` (`src/server/ordering/service.ts:198`) serves all three channels (`order_channel` = `web`, `pos`, `whatsapp`); the POS wraps it with `recordSale` (`src/server/pos/record-sale.ts:147`) which adds tenders (`order_payments`), an append-only discount/void trail (`pos_adjustment_events`), and device-level idempotency (`pos_order_receipts`). Offline tills replay queued sales through `POST /api/pos/v1/sync/events` (`src/server/pos/sync-ingest.ts`, idempotent on `pos_sync_event_receipts`).
- **Payments** — **there is still no gateway**: no `PaymentGateway` interface, no Paymob code, no `payment_gateway_events` / `settlement_*` tables. What exists is **manual payment with merchant confirmation**: `payment_method` is `cash | instapay | vodafone_cash | mobile_wallet` (`src/server/ordering/schema.ts:14`); a tenant enables its offline methods in `tenant_offline_methods` (`src/server/payments/offline/`); a non-cash web order needs a payment reference and starts at `pending_verification` (`placeOrder`, `service.ts:216-224`); a user with `payments:confirm` confirms or rejects it from `/dashboard/payments` (`confirmOrderPayment` / `rejectOrderPayment`, `service.ts:1037`, `1111`). Cash orders are marked paid by hand (`markPaid`, `service.ts:989`). POS tenders record `cash | card | other` (`src/server/pos/tender-schema.ts:9`); card is record-only.
- **Stock** — the ledger is live. `inventory_items`, `storage_locations` (per branch), `inventory_lots`, the append-only `stock_ledger`, `recipes` / `recipe_components`, `product_inventory_links` and `stock_counts` are in `src/server/inventory/schema.ts`; quantities are fractional `numeric` with a unit of measure. The `inventory` capability is on for all four verticals and `recipes` for restaurant only (`src/server/verticals/registry.ts`). `placeOrder` deducts FIFO per sold line through `deductForOrderLine` (`service.ts:654-668`, `src/server/inventory/service.ts:805`) and a cancel reverses it with `refund_restock` rows (`reverseOrderDeductions`, `inventory/service.ts:938`). Two things from the flat-counter era remain: `products.stockQuantity` / `product_variants.stockQuantity` still exist as a mirror of sellable on-hand that the storefront's in-stock check and `placeOrder`'s early out-of-stock refusal read (`syncLinkedSellable`, `inventory/service.ts:649`; `service.ts:319`, `362`), and a POS refund's per-line restock still adds back to that integer instead of writing a ledger row (`restockRefundedLines`, `service.ts:813`, called from `src/server/pos/refund.ts:364`).
- **Audit** — a tenant-side, hash-chained `audit_events` log exists (`src/server/audit/service.ts:48`, `recordAuditEvent`, written inside the caller's transaction), with the chain head in `audit_chain_heads`, an append-only trigger (`audit_events_append_only`, migrations `0018` and `0034`), auth events (`auth-events.ts`), audited sensitive reads (`read-events.ts`) and a coverage guardrail test (`coverage.ts`, `coverage.test.ts`). Chain verification runs on demand (the `/dashboard/audit` page and `GET /api/audit/chain/status`, `src/server/audit/verifier.ts`); **no scheduled verifier exists**. The platform `audit_logs` table stays separate. There is still **no logger, APM or metrics pipeline**: errors go to `console.error`.
- **Reporting** — `src/server/analytics/service.ts` holds the on-the-fly aggregations behind four dashboard report pages (`src/app/dashboard/analytics/{sales,financial,inventory,purchasing}`), gated by `reports:view` (financial cards by `reports:financial`). The `advanced_analytics` plan flag **is enforced** on those four pages (`requireAdvancedReports`, `src/app/dashboard/analytics/reports-permission.ts`). The POS has X and Z reports (`src/server/analytics/pos-reports.ts`, `GET /api/pos/v1/reports/{x,z}`). The reconciliation summary reads `reconciliation_runs` behind a `tableExists` guard and returns nothing, because that table does not exist (`analytics/service.ts:349-353`). No rollup tables exist.
- **Comms** — email goes through an `EmailProvider` interface with a Resend implementation (`src/server/email/`), fed by `notification_outbox` and drained by `GET /api/notifications/worker` (`src/server/notifications/worker.ts`; daily Vercel Cron in `vercel.json`); Resend delivery events return through a signed webhook into `email_events`. In-app notifications (`notifications`) target users or roles; of the eight `notification_type` values only `low_stock`, `po_sent` and `system_alert` are emitted by any code path today. WhatsApp ordering runs on the WhatsApp Cloud API (`src/server/whatsapp/`), including order-status messages (`whatsapp_status_queue`). Realtime refresh uses Supabase Realtime broadcast (`src/server/realtime/publish.ts`). There is no SMS or push channel.
- **Fiscal** — ETA e-receipts and e-invoices are implemented in `src/server/fiscal` behind a `FiscalProvider` interface (merged in PR #198): `eta_submissions`, `eta_tenant_config`, `eta_pos_credentials`, `eta_device_chains`, `product_tax_codes`; a drain behind `GET /api/fiscal/worker` (every 15 minutes from `.github/workflows/fiscal-worker.yml`, daily from `vercel.json`); owner-only configuration under `/dashboard/fiscal` (`fiscal:manage`). It runs only for tenants with country `EG` whose ETA configuration is `active` (`isFiscalEnabled`, `src/server/fiscal/enqueue.ts:27`). **It has not been run against ETA's preproduction environment**: the items that can only be closed there are still unchecked in Task 11 of `docs/ailab/plans/2026-08-31-eta-round-2.md`. `credit_note` rows are queued for refunds of B2B invoices but nothing builds or submits them (`src/server/fiscal/worker.ts`).
- **POS offline** — the till is offline-first: a local SQLite event store, offline sign-in against a synced roster, and replay on reconnect (`apps/pos/electron/_offline/`, wired in `apps/pos/electron/pos-main.ts`; merged in PR #138).

---

## Decisions (locked)

These come from the product owner and hold across every spec below. The last column is the implementation state on `main` as of 2026-12-07; the decisions themselves are unchanged.

| # | Decision | Choice | Implementation state (2026-12-07) |
|---|----------|--------|-----------------------------------|
| D1 | Audit log | **Append-only, hash-chained (tamper-evident), device/session fingerprinted, and SYSTEM-WIDE.** Every action carries `prev_hash`/`entry_hash` plus a `{deviceId, appVersion, ip, userAgent}` fingerprint. Covers **all mutations + auth events (login/logout/failed) + sensitive reads/exports** (customer PII, financial/reconciliation reports, cross-cashier sales, data exports — not ordinary reads) across **every domain** and **all actor types** (staff, manager, owner, customer, system). A **coverage guardrail test** fails CI if a mutating service/route doesn't emit. The existing platform super-admin `audit_logs` table stays **separate**. | **Implemented** (Spec 4): `src/server/audit/`. Chain verification is on demand, not periodic. |
| D2 | Reconciliation scope | **Daily close + cash drawer + external settlement.** Ties every order to its tenders across POS + online, reconciles counted cash per shift, and matches a gateway's settlement/payout to recorded tenders. | **Partly implemented.** Cash drawer per shift (opening float, movements, counted vs expected, variance) is built (Spec 2, `src/server/pos/shifts.ts`). Daily close, order↔tender integrity runs and external settlement (Spec 7) are **not built**: `reconciliation_runs` and `reconciliation_exceptions` do not exist. |
| D3 | Payment gateway | **Paymob first**, behind a `PaymentGateway` provider interface (mirrors the existing `BillingProvider`). EG/EGP-native. Tap, Checkout.com, Fawry, Stripe are future providers on the same interface. **⏸ PARKED 2026-07-24 — owner deciding separately; implementation of Specs 6/7 settlement held until a provider is chosen.** | **Not implemented, parked.** No gateway code. Manual InstaPay / Vodafone Cash / mobile-wallet payment with merchant confirmation exists instead (`src/server/payments/offline/`); it is not a `PaymentGateway` provider. |
| D4 | Inventory depth | **Recipe/BOM auto-deduction.** Selling a dish deducts its ingredient lots FIFO; retail items deduct finished-goods stock. Requires a stock **ledger**, **unit-of-measure**, **per-branch storage locations**, and fractional quantities. | **Implemented** (Spec 8): `src/server/inventory/`. The legacy integer counter survives as a mirror, and POS refund line restock still writes to it (see "Where we are today"). |
| D5 | Suppliers & purchasing | **PO tracking + receiving + send-to-supplier.** Full PO lifecycle, receiving against PO increments lots, PO-vs-received-vs-invoice variance, and the PO can be emailed to the supplier from the system. | **Implemented** (Spec 9): `src/server/purchasing/` (PO lifecycle, receiving into lots, variance view, PO emailed to the supplier through the outbox, reorder rules and reorder check). |
| D6 | Reporting | **Cross-channel, dual-surface.** Manager reports on the web dashboard span POS + online; the POS gets operational **X / Z reports**. Gated by a new `reports:view` permission and the (now-enforced) `advanced_analytics` entitlement. | **Implemented** (Spec 10): dashboard report pages and POS X / Z reports; `reports:view`, `reports:financial` and `advanced_analytics` are enforced. The reconciliation summary card is empty until Spec 7 exists. |
| D7 | Email / notifications provider | **Resend first**, behind an `EmailProvider` interface. Free tier (3k/mo, 100/day) covers POs + alerts; Brevo (free-forever, SMTP relay) and Amazon SES (cheapest at scale) are alternatives on the same interface. No self-hosted SMTP. Requires a verified sending domain + DNS (SPF/DKIM/DMARC). Chosen 2026-07-24. | **Implemented** (Spec 5): `EmailProvider` with `ResendEmailProvider` (`src/server/email/`). Brevo and SES are not implemented. Sending-domain and DNS state is not visible from the repo. |
| D8 | Fiscal compliance | **ETA e-Invoicing & e-Receipts is IN SCOPE (Spec 11).** POS + online sales submit to the Egyptian Tax Authority; receipts carry the ETA UUID + QR code; refunds issue credit notes; products carry EGS/GS1 tax codes. Built behind a `FiscalProvider` interface so other tax regimes can be added. Exact ETA API/mandate details verified against current ETA docs during speccing. Added 2026-07-24. **Full regulatory research: `docs/references/eta/regulations.md` (verified 2026-08-30).** | **Implemented in code** (Spec 11, PR #198): `src/server/fiscal/`, `FiscalProvider` with `EtaFiscalProvider` and a no-op for other countries. **Never run against ETA's preproduction environment**; credit notes are queued but not built or submitted. |
| D9 | Restaurant stock mode | **Both, per product.** Dishes default to made-to-order (recipe/BOM deduction); packaged/retail items use finished-goods stock. `product_inventory_links.kind` selects per product. Resolves the former open question #5. | **Implemented**: the column is `product_inventory_links.link_type` (`recipe` or `finished_good`), not `kind`. |

### Consequences of the locked decisions (state on 2026-12-07)

When this roadmap was written none of these existed. Today:

- **A payment gateway integration** (D2, D3) — **still does not exist**; with it parked there is nothing for the settlement layer to reconcile against.
- **An outbound email / notification layer** (D5 send-to-supplier, D4 low-stock alerts) — **built** (Spec 5).
- **A stock ledger + UoM + per-branch storage + the `inventory` capability turned on for restaurants** (D4) — **built** (Spec 8).
- **Enforcement of the `advanced_analytics` entitlement** (D6) — **built** (Spec 10).

---

## The full sequence

`✅` merged to `main` · `⏸` parked · `☐` not built

State as of 2026-12-07, checked against the code (see "Where we are today" for file references).

| Spec | Title | State | Depends on | Requested here |
|------|-------|-------|------------|----------------|
| 1 | Sale & Tender | ✅ merged | — | — |
| 2 | Shifts & Cash Drawer | ✅ merged (`src/server/pos/shifts.ts`, `cash-movements.ts`) | 1 | prerequisite for reconciliation |
| 3 | Refunds & Sales History | ✅ merged (`src/server/pos/refund.ts`, `sales-history.ts`) | 1 | prerequisite for reconciliation + reporting |
| 4 | **Audit & Fingerprint Log** | ✅ merged (`src/server/audit/`) | 1 | **logging** |
| 5 | **Notifications & Outbound Email** | ✅ merged (`src/server/notifications/`, `src/server/email/`) | 1 | prerequisite for alerts + send-PO |
| 6 | **Payments & Gateway** (Paymob) | ⏸ PARKED — spec written, no gateway code. Manual InstaPay / Vodafone Cash / wallet payment with merchant confirmation exists outside this spec | 1 | prerequisite for reconciliation |
| 7 | **Transaction Reconciliation** | ☐ not built — spec written; `reconciliation_runs` does not exist. The cash-drawer layer it draws on shipped with Spec 2 | 2, 3, 6 | **reconciliation** |
| 8 | **Inventory Core + Recipes/BOM** | ✅ merged (`src/server/inventory/`) | 1 | **inventory** |
| 9 | **Suppliers & Purchasing** | ✅ merged (`src/server/purchasing/`) | 8, 5 | **inventory / suppliers** |
| 10 | **Cross-Channel Reporting** | ✅ merged (`src/server/analytics/`); its reconciliation card stays empty until Spec 7 | 3, 4, 6, 7, 8, 9 | **reporting** |
| 11 | **Fiscal Compliance — ETA e-Invoicing & e-Receipts** | ✅ merged (PR #198, `src/server/fiscal/`); not yet run against ETA's preproduction environment | 1, 3 | **e-invoicing (promoted from backlog)** |

### Dependency graph

```
Spec 1  Sale & Tender  ✅
  │
  ├── Spec 2  Shifts & Cash Drawer ✅ ──┐
  ├── Spec 3  Refunds & Sales Hist ✅ ──┤
  ├── Spec 4  Audit & Fingerprint  ✅   │
  ├── Spec 5  Notifications/Email  ✅ ──┐│
  ├── Spec 6  Payments & Gateway   ⏸ ──┼┴──► Spec 7  Reconciliation ☐
  │                                     │
  └── Spec 8  Inventory + Recipes  ✅ ──┴──► Spec 9  Suppliers & Purchasing ✅
                                                     │
      All of the above ─────────────────────────────┴──► Spec 10  Cross-Channel Reporting ✅

Spec 1 (+ Spec 3 for refunds) ──► Spec 11  Fiscal Compliance (ETA) ✅
```

**What is left of this sequence:** Spec 6 (Payments) is parked until a gateway is chosen, and Spec 7 (Reconciliation) waits on it for the settlement layer; its order↔tender integrity and daily-close layers do not depend on a gateway but are not built either. Spec 10 was built ahead of 6 and 7, so its reconciliation summary reads a table that does not exist yet and shows nothing. Spec 11 is merged but still has to be exercised against ETA's preproduction environment before go-live.

---

## Canonical names (authoritative for all specs)

**New tables** — all tenant-scoped with FORCE RLS unless noted. The last column is whether the table exists in the schema on `main` (Drizzle snapshot `0055`).

| Area | Tables | In the schema (2026-12-07) |
|------|--------|----------------------------|
| Shifts (2) | `pos_shifts`, `cash_counts` (opening/closing count + variance), `cash_movements` (pay-in/out, drops, no-sale) | yes |
| Refunds (3) | `refunds`, `refund_lines`, `refund_payments` (refund tenders — money out) | yes |
| Audit (4) | `audit_events` (append-only, RLS), `audit_chain_heads` (one row/tenant, chain head + seq) | yes |
| Notifications (5) | `notifications`, `notification_outbox` (email send queue), `email_events` (provider webhooks) | yes |
| Payments (6) | extend `order_payments` (`gatewayProvider`, `processorTxnId`, `status`); `payment_gateway_events` (raw webhook + idempotency), `settlement_batches`, `settlement_lines` | **no** — none of these columns or tables exist. Manual payments (migration `0017`) added `tenant_offline_methods`, `orders.payment_reference`, and the `instapay` / `vodafone_cash` / `mobile_wallet` values of `payment_method` instead |
| Reconciliation (7) | `reconciliation_runs`, `reconciliation_exceptions` (cash variance draws on Spec 2's `cash_counts`) | **no** |
| Inventory (8) | `inventory_items`, `storage_locations` (per branch), `inventory_lots`, `stock_ledger` (append-only), `recipes`, `recipe_components`, `product_inventory_links`, `stock_counts`, `stock_count_lines` | yes |
| Purchasing (9) | `suppliers`, `purchase_orders`, `purchase_order_lines`, `po_receipts`, `po_receipt_lines` | yes, plus `supplier_items` and `reorder_rules` |
| Reporting (10) | *optional* rollups `daily_sales_rollup`, `daily_inventory_rollup` | **no** — reports aggregate on the fly |
| Fiscal (11) | `eta_submissions` (invoice/receipt/credit-note submissions + UUID/QR/status), `product_tax_codes` (EGS/GS1 code + tax type per product), `eta_tenant_config` (registration + encrypted credentials) | yes, plus `eta_pos_credentials` and `eta_device_chains`. Credentials are stored as `env://` references to secrets, not as encrypted values (`src/server/fiscal/config.ts`) |

**New permissions** (`src/server/rbac/permissions.ts`):
`audit:view`, `payments:manage`, `reconciliation:manage`, `inventory:view`, `inventory:manage`, `inventory:count`, `purchasing:manage`, `suppliers:manage`, `reports:view`, `reports:financial`.
Default mapping — **owner:** all; **manager:** all except `reports:financial` is owner+manager, `reconciliation:manage` owner+manager; **staff:** `inventory:view`, `inventory:count` only.
*As built (2026-12-07):* all of these exist except `payments:manage` (Spec 6 is parked); manual payment confirmation uses `payments:confirm` (owner + manager) and fiscal configuration uses the owner-only `fiscal:manage`. The full matrix is in `docs/requirements/functional.md` §4.

**New vertical capabilities** (`src/server/verticals/registry.ts`):
`inventory` (lots + ledger; replaces the legacy flat `stockTracking` — on for retail/pharmacy/timber **and** restaurant), `recipes` (restaurant only). `stockTracking` kept as a legacy alias through the migration window.
*As built (2026-12-07):* both capabilities exist as described; `stockTracking` is still present and is `true` for all four verticals.

**New provider interfaces** (mirroring `BillingProvider`):
`PaymentGateway` (default provider: `PaymabGateway`), `EmailProvider` / `NotificationProvider`.
*As built (2026-12-07):* `EmailProvider` exists (`src/server/email/provider.ts`); the notification seam is named `NotificationChannel` (`src/server/notifications/channels.ts`, channels `in_app` and `email`); `FiscalProvider` exists (`src/server/fiscal/provider.ts`); `PaymentGateway` does not exist.

**New money/units rule:** inventory quantities are `numeric` (fractional) with an explicit unit of measure; **sellable order-line quantities stay integer**. All monetary values keep the `money(n)` numeric-string convention.

---

## Architecture notes that cut across specs

### Auditing (Spec 4)
- Every mutating write emits `recordAuditEvent(ctx, {...})` **inside the same transaction** as the action, so the audit row is atomic with the change it records.
- The chain is **per-tenant**: `audit_chain_heads` holds `(tenantId, seq, headHash)`; append takes `pg_advisory_xact_lock(hashtext(tenantId))` (the same lock pattern `placeOrder` already uses for order numbers), computes `entry_hash = sha256(canonical(prev_hash, seq, tenant, actor, action, entity, metadata, createdAt))`, and advances the head.
- **Tamper-evidence** = an append-only DB trigger that raises on `UPDATE`/`DELETE` of `audit_events`, plus a periodic chain **verifier** that walks each tenant's chain and reports breaks. *As built (2026-12-07):* the trigger exists; the verifier (`src/server/audit/verifier.ts`) runs only when the audit page or `GET /api/audit/chain/status` is opened. Nothing schedules it.
- **Fingerprint** = `{deviceId, appVersion, ip, userAgent}` captured at the API boundary and threaded through `ctx`. POS already sends a device Bearer token + `X-POS-Cashier`; we add an `X-POS-App-Version` header and store a **hash** of the device token, never the token.
- The existing platform `audit_logs` stays for super-admin actions; `audit_events` is the tenant operational + tamper-evident log.

### Payments & reconciliation (Specs 6 → 7)
*Not built (2026-12-07): this section is still the design, not a description of code.*
- **`PaymentGateway` interface**: `createPayment`, `capture`, `refund`, `parseWebhook`, `fetchSettlement`. Paymob is the first implementation.
- **Online prepayment**: checkout creates a gateway payment → embedded/redirect → **webhook confirms** → write an `order_payments` row (method `card`/`wallet`) + flip `paymentStatus`. `payment_gateway_events` dedupes webhooks.
- **Reconciliation has three layers**: (a) *order↔tender integrity* — every order's tenders minus change tie to its total, no orphans, unique `clientPaymentId`; (b) *cash drawer* — expected vs counted per shift (needs Spec 2), variance flagged; (c) *external settlement* — match the gateway's payout/settlement lines to `order_payments` by `processorTxnId`, surface matched / unmatched / fee lines. Daily close aggregates all three across channels in tenant timezone and can be hash-anchored into the audit chain.

### Inventory, recipes & purchasing (Specs 8 → 9)
- **The flat integer counter is replaced by a ledger.** `stock_ledger` is append-only (receive, sale_deduction, adjustment, count, transfer, waste, refund_restock, production); `inventory_lots` cache remaining quantity for FIFO/expiry; on-hand is derivable from the ledger.
- **`placeOrder`'s stock step is rewired**: for each sold line, resolve `product_inventory_links` → if a **recipe**, deduct each component (scaled by sold qty) FIFO from the branch's kitchen location; if **finished-goods**, deduct the linked item's lot at the branch's retail location. The existing guarded-update concurrency semantics are preserved via lot-remaining checks.
- **Restaurants can't be blocked at the till** — a per-tenant `allowNegativeStock` policy lets kitchens oversell ingredients (deduction still recorded, on-hand goes negative and alerts) rather than failing a sale.
- **Per-branch stock** arrives via `storage_locations` (branchId) — fixes today's single-global-count limitation.
- **Migration**: existing `products.stockQuantity` / `product_variants.stockQuantity` are seeded into `inventory_items` + opening-balance ledger entries; retail continuity preserved.

**Built 2026-08-04 (Part A/B) — three things later specs must know:**
- **There is ONE platform UoM enum**, `unit_of_measure` in `src/server/catalog/uom.ts` (decision T1, shipped by P4). Spec 8 imports it rather than declaring `inventory_uom`. It is a **superset**: it also carries P4's sellable `m`/`m2`/`bf`, which are not stockable. A pg enum cannot express the subset, so `assertInventoryUom` in `src/server/inventory/uom.ts` is the boundary — **any new code writing a UoM-bearing inventory row must pass through it.**
- **Spec 10's inventory reports were written against guessed column names and all of them were wrong** (`remaining_qty`/`qty_remaining`, `name`/`name_en`, `quantity`/`qty`, `movement_type`/`type`, `expected_qty`/`system_qty`, `stock_count_id`/`count_id`, `created_at`/`started_at`). Corrected when the tables landed. The lesson for Specs 9/11: a `tableExists` guard hides a schema mismatch until the table appears, so forward-written SQL needs re-checking against the real DDL on the day it goes live.
- **`getLowStock` is guarded on `reorder_rules`, not on the inventory tables**, because the reorder point is per item per location in that table (Part D) — deliberately not a column on `inventory_items`. **Spec 9 must verify that query against the real table when it builds `reorder_rules`**; it has never executed. *Update 2026-12-07:* `reorder_rules` now exists (`src/server/purchasing/reorder-schema.ts`) and `getLowStock` is called in `src/server/analytics/reports.test.ts`; whether that test covers every column of the query was not checked for this refresh.
- **Recipe authoring is an API this spec added, not one it specified.** The design doc's API section lists only items / on-hand / adjustments / transfers / counts, so a BOM could originally only be created by direct DB writes. `/api/inventory/recipes`, `/recipes/[id]` and `/product-links` fill that gap; Spec 9's purchasing surface should assume they exist.
- **Expired lots are excluded from FIFO**, so an item's on-hand can legitimately exceed what is sellable. Any report that treats on-hand as available stock (Spec 10 valuation is fine; a future "what can we sell" view is not) must subtract expired lots itself.
- **Cut-to-size policy is fixed, not configurable**: `KERF_MM = 3` and `MIN_OFFCUT_MM = 300` are constants in the inventory service. Fine for launch; a real yard with a different blade or scrap threshold needs them promoted to tenant settings before the numbers start lying.
- **Purchasing**: `purchase_orders` lifecycle draft → sent → partially_received → received → closed; receiving writes lots + ledger rows; PO-vs-received-vs-invoice variance is a reconciliation report. **Send-to-supplier** renders the PO and emails it via the Spec 5 layer.
- **Low-stock alerts**: reorder point/qty per item per location; a scheduled check raises `notifications` and can pre-fill a draft PO.

### Reporting (Spec 10)
- **Web dashboard (managers):** sales by channel / branch / cashier / payment method, refunds & voids, discounts, tenders & tips, daily reconciliation summary, inventory (on-hand valuation, consumption, wastage, count variance, low-stock), purchasing (spend by supplier, received vs invoiced).
- **POS (Electron):** **X report** (mid-shift, non-resetting) and **Z report** (shift close, ties to Spec 2), per-cashier sales, drawer count — served through the POS bridge, scoped to device/branch.
- **Entitlement**: enforce `advanced_analytics` for advanced reports; base sales stay in the base plan. New `reports:view` (owner+manager) and `reports:financial` (owner+manager) permissions.
- **Performance**: current on-the-fly aggregation is fine for MVP; optional nightly rollup tables are the escape hatch for long-range cross-channel/inventory reports.
- **Known wart**: several analytics readers run `Promise.all` over queries sharing ONE transaction client (`analytics/service.ts`, `analytics/pos-reports.ts`). node-postgres serializes them anyway and now emits a DeprecationWarning ("client.query when the client is already executing") in test output. The parallelism is illusory — sequential awaits inside the tx are the fix whenever someone next touches those readers.

---

## Future iterations (POS backlog)

Beyond the numbered specs above, these are the gaps between ServeOS's POS and a full-featured
restaurant/retail register. Not scheduled — captured now so the data model leaves room
for them (e.g. table/seat ids, terminal ids, customer ids) rather than being retrofitted.
State as of 2026-12-07: item 1 has shipped, item 2 became Spec 11, and **items 3 to 10 are not started**; the notes say what little adjacent code exists.

1. ✅ **SHIPPED (PR #138)** — **Offline-first resilience.** The till keeps selling through an internet drop and syncs on reconnect: a local SQLite event store and offline sign-in in `apps/pos/electron/_offline/` (no longer parked), replayed through `POST /api/pos/v1/sync/events`.
2. ✅ **PROMOTED to Spec 11 (2026-07-24), merged in PR #198** — Egyptian Tax Authority (ETA) e-invoicing / e-receipt. No longer backlog (see D8 and the sequence table for what is still open).
3. **Dine-in & table management** — not started. The POS is walk-in only (hardcoded "Walk-in", pickup — `src/server/pos/record-sale.ts:273-274`). Restaurants need a floor plan, table tabs, seat/course assignment, and transfer / merge / split checks. Held tickets (Spec 1) are a partial stand-in.
4. **Kitchen Display System (KDS) + kitchen printing** — not started; orders sit in the `OrdersQueue` screen. Needs prep timers, station routing, ESC/POS thermal chits, and a bump-bar flow.
5. **Peripheral hardware** — not started. Receipt printer (ESC/POS), cash-drawer kick, barcode scanner (retail), weighing scale (sold-by-weight — ties to inventory UoM in Spec 8), customer-facing display. Receipts and reprints go through the system print dialog today (`window.print()` in `apps/pos/src/screens/OrderScreen.tsx` and `SalesHistory.tsx`).
6. **Loyalty, store credit & gift cards** — not started. `store_credit` exists only as a `refund_method` value recorded on a refund tender (`src/server/pos/refund-schema.ts`); there is no credit balance, points or gift-card model behind it.
7. **Promotions & combos engine** — not started. Rules-based meal deals, BOGO, happy-hour, and coupon codes, beyond Spec 1's manual line/order discounts (`promo` is only a discount reason code).
8. **Instant "86" / availability toggle** — not started on the POS. Per-branch availability exists (`branch_product_availability.is_available`, honoured by `placeOrder`) but is set from the dashboard only (`setBranchAvailability`, `src/server/catalog/service.ts`).
9. **Staff time clock & tip pooling** — not started. Clock-in/out and tip-out distribution / labour reporting (Spec 2 covers cash, not labour).
10. **Delivery dispatch** — not started. Driver assignment and tracking for delivery orders.

---

## Open questions for the owner

1. **Payment gateway (D3):** ⏸ **PARKED 2026-07-24** — owner deciding separately. Specs 6 (Payments) and 7 (Reconciliation) are written; implementation of the settlement layer is held until a provider is chosen. The cash + integrity reconciliation layers do **not** wait on this. *(Still parked on 2026-12-07. The cash-drawer layer shipped with Spec 2; the integrity layer is not built.)*
2. **Email provider (Spec 5):** ✅ **RESOLVED** — **Resend**, behind the `EmailProvider` interface (see D7). Needs a verified sending domain + DNS records from the owner. *(The provider is implemented; whether the domain is verified cannot be read from the repo.)*
3. **Shifts & Refunds (Specs 2, 3):** ✅ **RESOLVED** — this roadmap absorbs and specs them (drafted 2026-07-24) so reconciliation is unblocked.
4. **Integrated POS card terminals** vs. "record-only" card tenders — ⏸ parked alongside #1; specs default to record-only, and integrated terminals will come with the chosen gateway/hardware vendor.
5. ✅ **RESOLVED (2026-07-24)** — restaurant stock mode is **both, per product** (see D9): dishes = made-to-order (recipe/BOM), packaged/retail items = finished-goods, selected by `product_inventory_links.kind`.
