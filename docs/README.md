# ServeOS Documentation

ServeOS is a **multi-tenant commerce and operations platform** for small businesses, built for Egypt first (EGP pricing, Arabic-first marketing). Storefront orders, counter POS sales and WhatsApp orders are stored and processed as the same kind of order in one tenant-isolated Postgres database.

Each tenant runs one **vertical**:
- **Restaurant** — modifiers, recipes (ingredient deduction), service charge
- **Retail** — variants, finished-goods stock
- **Pharmacy** — variants, prescription upload and pharmacist review
- **Timber** — dimensional products (m / m² / board feet), cut-to-size stock with kerf, trade accounts

Fulfillment is pickup or delivery for all verticals.

## Surfaces

```mermaid
flowchart TD
    Customer([Customer]) --> SF["Storefront PWA<br/>{slug}.serveos.tech"]
    Customer --> WA["WhatsApp ordering"]
    Staff([Tenant staff]) --> Dash["Merchant dashboard<br/>app.serveos.tech"]
    Staff --> POS["Desktop POS<br/>apps/pos (Electron)"]
    Admin([Platform admin]) --> Console["Admin console<br/>admin.serveos.tech"]
    Visitor([Visitor]) --> Mkt["Marketing site<br/>serveos.tech / www"]

    SF --> App
    WA --> App
    Dash --> App
    Console --> App
    Mkt --> App
    POS -->|/api/pos/v1/*, offline sync| App
    App["Next.js 16 app (src/proxy.ts host routing)"] --> DB[("PostgreSQL + FORCE RLS")]
```

## Tech stack

- **Web:** Next.js 16 (App Router, Proxy), React 19, Tailwind CSS v4, Radix UI, lucide-react, Recharts
- **Data:** PostgreSQL (Supabase) + Drizzle ORM, Row-Level Security per tenant
- **POS:** Electron + Vite + React, `better-sqlite3` offline event store
- **Integrations:** Resend (email), WhatsApp Cloud API, Supabase Storage + Realtime, Egyptian Tax Authority e-receipt / e-invoice APIs (EG tenants with ETA activated)
- **Testing:** Vitest (DB-backed), Playwright
- **Ops:** Vercel (prod + QA projects), GitHub Actions (CI, deploy watch, backups to Cloudflare R2)

## Business model

Tenants subscribe; their customers use the storefront. Four plans, EGP per month (`src/server/subscription/plans.seed.ts`):

| Plan | Price | Branches | Staff | Products | WhatsApp numbers | Orders / month | Messages / month |
|---|---|---|---|---|---|---|---|
| Free (`basic`) | 0 | 1 | 2 | 50 | 0 | 200 | 0 |
| Starter (`pro`) | 499 | 3 | 10 | 500 | 1 | 2000 | 5000 |
| Growth (`growth`) | 699 | 5 | 25 | 2000 | 2 | 10000 | 20000 |
| Professional (`enterprise`) | 1099 | 50 | 200 | 100000 | 10 | 100000 | 100000 |

Feature flags per plan: `online_ordering` on all four; `whatsapp` and `custom_theme` from Starter up; `advanced_analytics` on Growth and Professional; `custom_domain` on Professional only; `reservations` off on every plan.

What the code enforces today (`src/server/entitlements/service.ts` and its callers): the `branches`, `products` and `whatsapp_numbers` limits, and the `online_ordering`, `whatsapp` and `advanced_analytics` features. The `staff`, `orders_per_month` and `messages_per_month` limits and the `custom_domain`, `custom_theme` and `reservations` flags are stored on the plan but no code reads them (orders are counted in `usage_counters`, but the count is never checked).

Billing is manual (payment proof, admin confirmation) behind the `BillingProvider` interface; no card payment gateway is integrated.

## Locked decisions (from [ROADMAP.md](./ROADMAP.md))

- **D1** hash-chained, fingerprinted, system-wide audit log — implemented (chain verification runs on demand; nothing schedules it)
- **D2** reconciliation: daily close + cash drawer + external settlement — cash drawer per shift implemented; daily close, order↔tender integrity runs and settlement are **not built** (Spec 7; no `reconciliation_runs` table)
- **D3** Paymob-first payment gateway — **parked**, no gateway code. Manual InstaPay / Vodafone Cash / mobile-wallet payment with merchant confirmation exists instead
- **D4** recipe/BOM auto-deduction with FIFO lots — implemented
- **D5** full PO lifecycle — implemented
- **D6** cross-channel, dual-surface reporting — implemented (the reconciliation summary stays empty until Spec 7 exists)
- **D7** Resend for email — implemented
- **D8** ETA e-invoicing & e-receipts (Spec 11) — **implemented in `src/server/fiscal` (PR #198)**, for tenants with country `EG` and ETA activated; not yet run against ETA's preproduction environment, and credit notes are queued but not submitted
- **D9** recipe or finished-goods stock per product — implemented

## Documentation map

| Document | What it covers |
|---|---|
| [CONTEXT.md](../CONTEXT.md) | Domain glossary |
| [requirements/functional.md](./requirements/functional.md) | Verticals, modules (including fiscal), roles & permissions (matrices derived from the registry and RBAC code) |
| [requirements/non-functional.md](./requirements/non-functional.md) | Performance targets, security, concurrency, reliability, compliance status |
| [architecture/overview.md](./architecture/overview.md) | Context/containers, routing, modules, tenancy, POS, deployment |
| [flows/sequence-diagrams.md](./flows/sequence-diagrams.md) | 10 end-to-end flows |
| [flows/state-machines.md](./flows/state-machines.md) | Every status enum and its real transitions, including ETA submissions |
| [getting-started/onboarding.md](./getting-started/onboarding.md) | Where to start (setup lives in [NEW-LAPTOP-SETUP.md](./NEW-LAPTOP-SETUP.md)) |
| [getting-started/codebase-conventions.md](./getting-started/codebase-conventions.md) | Layout, modules, naming, patterns |
| [database/erd.md](./database/erd.md) | ERD (drawn from the foreign keys in the Drizzle snapshot), tables by schema file |
| [database/tables.md](./database/tables.md) | Every table, column and enum (77 tables, 42 enums; generated from Drizzle snapshot `0055`) |
| [api/README.md](./api/README.md) | Route catalog (75 route files, 93 handlers) and Server Actions (34 files, 89 actions), enumerated from source |
| [testing/testing-strategy-and-gaps.md](./testing/testing-strategy-and-gaps.md) | Test tiers, fixtures, CI, known gaps |
| [ROADMAP.md](./ROADMAP.md) | Spec sequencing and decisions |
| [prds/](./prds/) | PRDs (MASTER-PRD, PRD-002 cross-channel reporting, high-level product and ZATCA PRDs) |
| [references/](./references/) | Operational truth: environments, QA setup, backup/restore, realtime, providers |
| `docs/{ailab,superpowers,moai,adham-ai}/` | Per-agent design specs and plans; each feature's `*-design.md` is its spec of record |

Setup, environments, test users and the POS run loop are in the [root README](../README.md) and [NEW-LAPTOP-SETUP.md](./NEW-LAPTOP-SETUP.md).
