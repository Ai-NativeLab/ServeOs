# Architecture Overview

ServeOS is one Next.js 16 application (all web surfaces) plus an Electron POS, backed by a single PostgreSQL database with Row-Level Security.

## 1. System context

```mermaid
C4Context
    title System context

    Person(customer, "Customer", "Orders on the storefront or over WhatsApp")
    Person(merchant, "Tenant staff", "Owner, manager, staff, pharmacist")
    Person(admin, "Platform admin", "super_admin")

    System(serveos, "ServeOS", "Next.js app + Electron POS")

    System_Ext(supabase, "Supabase", "Postgres, Storage (media + prescriptions buckets), Realtime")
    System_Ext(vercel, "Vercel", "Hosting, builds, daily cron")
    System_Ext(gha, "GitHub Actions", "CI, deploys, scheduled jobs (ETA drain, reorder check, backups, demo reset)")
    System_Ext(r2, "Cloudflare R2", "Nightly database backups")
    System_Ext(resend, "Resend", "Transactional email + delivery webhooks")
    System_Ext(meta, "WhatsApp Cloud API (Meta)", "Conversational ordering")
    System_Ext(eta, "ETA (Egyptian Tax Authority)", "E-receipt and e-invoice submission APIs")

    Rel(customer, serveos, "Browses, orders")
    Rel(merchant, serveos, "Dashboard, POS")
    Rel(admin, serveos, "Admin console")
    Rel(serveos, supabase, "SQL, file upload, realtime publish")
    Rel(serveos, resend, "Sends email")
    Rel(serveos, meta, "Sends/receives messages")
    Rel(serveos, eta, "Submits fiscal documents, polls verdicts (EG tenants)")
    Rel(gha, serveos, "Calls /api/fiscal/worker every 15 min")
    Rel(vercel, serveos, "Runs")
```

**Fiscal (ETA):** Egyptian e-receipts and e-invoices are implemented in `src/server/fiscal` (merged in #198) and run only for tenants with country `EG` whose ETA configuration is `active`. The open "VERIFY" items that can only be closed against ETA's preproduction environment (the receipt uuid blanking rule and the CAdES `issuerSerial` tag among them) are still unchecked in `docs/ailab/plans/2026-07-24-eta-einvoicing-and-ereceipts.md` and `docs/ailab/plans/2026-08-31-eta-round-2.md`, so the pipeline has not been confirmed against the tax authority's test environment.

Not integrated today: a card payment gateway (Paymob is the chosen first provider but Specs 6–7 are parked; there is no gateway code, and `src/server/payments` holds only the manual InstaPay / Vodafone Cash / wallet methods that a merchant confirms by hand) and Saudi e-invoicing (ZATCA — PRD only). See [non-functional.md §5](../requirements/non-functional.md#5-compliance).

## 2. Containers

```mermaid
C4Container
    title Containers

    Person(customer, "Customer")
    Person(staff, "Tenant staff")

    System_Boundary(b, "ServeOS") {
        Container(web, "Next.js 16 app", "React 19, App Router", "Storefront, dashboard, admin, marketing, /api/*, business logic in src/server/*")
        ContainerDb(pg, "PostgreSQL", "Supabase", "Tenant data under FORCE RLS")
        Container_Boundary(pos, "POS terminal") {
            Container(electron, "Electron POS", "Electron, Vite, React", "apps/pos")
            ContainerDb(sqlite, "Local store", "better-sqlite3", "Offline event log + cached catalog/roster")
        }
    }

    Rel(customer, web, "HTTPS")
    Rel(staff, web, "HTTPS")
    Rel(staff, electron, "Uses")
    Rel(electron, web, "/api/pos/v1/*", "HTTPS, device + cashier tokens")
    Rel(electron, sqlite, "Reads/writes")
    Rel(web, pg, "SQL", "pg pool")
```

## 3. Host-based routing

`src/proxy.ts` — the Next.js 16 **Proxy** (the convention that replaced `middleware.ts`) — classifies the request host with `classifyHost` (`src/middleware-routing.ts`) and sets request headers the app reads:

| Host | `x-surface` | Surface |
|---|---|---|
| `app.<root>` | `dashboard` | Merchant dashboard (`/login`, `/register`, `/dashboard`) |
| `admin.<root>` | `admin` | Platform admin console (`/admin`) |
| `<root>`, `www.<root>` | `marketing` | Marketing site (bilingual; also sets `x-locale`) |
| `<slug>.<root>` | `storefront` | Tenant storefront (installable PWA); also sets `x-tenant-slug` |
| anything else | `marketing` | |

`<root>` is `ROOT_DOMAIN`: `serveos.tech` in production, `qa.serveos.tech` on QA, `serveos.localhost` locally (port 3000). The proxy strips any client-supplied `x-tenant-slug` / `x-locale`. The root `src/app/page.tsx` serves only storefronts (`x-surface = storefront`); the marketing site lives under `src/app/(marketing)/[lang]`, and the proxy rewrites the marketing host's `/` to `/ar`.

The fifth surface is the desktop POS (`apps/pos`), which talks only to `/api/pos/v1/*`.

## 4. Domain modules

Business logic lives in **28** modules under `src/server/`:

```mermaid
graph TD
    subgraph PlatformGroup [Platform]
        tenancy
        auth
        rbac
        subscription
        entitlements
        billing
        onboarding
        platform
        enquiries
        demo
        verticals
    end
    subgraph CommerceGroup [Commerce]
        catalog
        branches
        ordering
        payments
        customers
        prescriptions
        banners
    end
    subgraph OperationsGroup [Operations]
        pos
        inventory
        purchasing
        analytics
        fiscal
    end
    subgraph InfraGroup [Infrastructure]
        audit
        notifications
        email
        realtime
        whatsapp
    end
```

Fifteen modules expose an `index.ts` barrel (auth, banners, billing, branches, catalog, email, entitlements, fiscal, onboarding, ordering, platform, rbac, subscription, tenancy, verticals); the other thirteen do not, and code across the repo imports module files directly (e.g. `@/server/pos/require-cashier`, `@/server/audit/service`). There is no enforced import boundary between modules.

Route handlers and Server Actions are thin: they authenticate, validate the body and call a service in `src/server/<module>/`.

**`fiscal`** is the ETA e-invoicing module. `resolveFiscalProvider` (`index.ts`) picks `EtaFiscalProvider` for a tenant with country `EG` and a no-op provider for every other country. A document is a row in `eta_submissions`: it is enqueued by the POS sale, the refund, a dashboard B2B invoice request or the reconcile sweep (`enqueue.ts`, `finalize.ts`), built and serialized (`build-document.ts`, `build-invoice.ts`, `serialize.ts`; invoices are CAdES-BES signed in `sign-invoice.ts` when a signing key is configured), then submitted and polled by `drainEtaSubmissions` (`worker.ts`) behind `GET /api/fiscal/worker`. Configuration, per-device credentials and product tax codes are managed through `config-service.ts` and gated by the owner-only `fiscal:manage` permission; secrets are stored as `env://` references, not values. Lifecycle: [state-machines.md §10](../flows/state-machines.md#10-fiscal-eta-submission-eta_submission_status).

## 5. Multi-tenancy

- 57 tenant tables carry `tenant_id` and have `ENABLE` + `FORCE ROW LEVEL SECURITY` with a policy on `app.tenant_id`.
- `withTenant(tenantId, tx => …)` (`src/db/with-tenant.ts`) opens a transaction and runs `SELECT set_config('app.tenant_id', $1, true)`; every query inside is filtered by RLS. Outside it, RLS tables return nothing.
- 20 control-plane tables (e.g. `tenants`, `users`, `sessions`, `plans`, `pos_devices`, `whatsapp_accounts`, `audit_logs`) have no RLS; server code reads them directly.
- RLS only binds a non-superuser role without `BYPASSRLS` — a superuser sees every tenant's rows. Production uses the `app` role (`NOBYPASSRLS`), CI's tests run as `serveos_ci` and local dev uses `serveos_app` (both `NOSUPERUSER NOBYPASSRLS`).

```mermaid
sequenceDiagram
    participant H as Route / Server Action
    participant S as Service
    participant DB as Postgres

    H->>H: authenticate → tenantId (session, device token or storefront slug)
    H->>S: call service(tenantId, …)
    S->>DB: BEGIN
    S->>DB: SELECT set_config('app.tenant_id', tenantId, true)
    S->>DB: queries (RLS filters by app.tenant_id)
    S->>DB: COMMIT / ROLLBACK
```

## 6. Verticals

`tenants.vertical` (`restaurant` | `retail` | `pharmacy` | `timber`) selects a descriptor in `src/server/verticals/registry.ts`: capability flags (`modifiers`, `variants`, `inventory`, `recipes`, `serviceCharge`, `dimensionalProducts`, `unitsOfMeasure`, `tradeAccounts`, `prescriptionUpload`, `pharmacistReview`, …), terminology (EN/AR), the storefront template (`menu` or `shop`) and checkout adjustments. Services call `requireCapability` / `getCapabilities` to gate behaviour. The full matrix is in [functional.md §2](../requirements/functional.md#2-verticals).

## 7. POS

- **Main process holds the secrets.** `apps/pos/electron/pos-main.ts` keeps the device and cashier tokens and makes every `/api/pos/v1/*` call; the React renderer reaches it through the `window.pos` context bridge (`preload.ts`).
- **Auth:** `Authorization: Bearer <deviceToken>` identifies the terminal; `X-POS-Cashier` identifies the signed-in human.
- **Fiscal receipts:** the catalog sync carries a `fiscalEnabled` flag; for a fiscal-enabled tenant the till reads `GET /api/pos/v1/sales/[id]/fiscal` to print the ETA QR (e-receipt) or ETA number (e-invoice), and can capture a business buyer at payment so the sale is filed as an e-invoice.
- **Offline-first:** a `better-sqlite3` store (`apps/pos/electron/_offline/`) records every action as an event and caches the catalog, pricing, shift policy and sign-in roster, so the till keeps selling without a network and replays events to `POST /api/pos/v1/sync/events` when it reconnects (shipped in #138).
- **Shared code:** money math (`src/lib/order-totals.ts`) is imported by both the server and the POS renderer (`@shared/order-totals`); drawer arithmetic lives in `src/server/pos/shift-math.ts`.

## 8. Data integrity

- **Hash-chained audit log:** `audit_events` rows carry `prev_hash` / `entry_hash` (SHA-256) per tenant; a trigger blocks UPDATE/DELETE.
- **Stock ledger:** `stock_ledger` is append-only by convention; lots (`inventory_lots.qty_remaining`) are a FIFO cache over it.
- **Idempotency:** `pos_order_receipts` (device + client order id), `pos_sync_event_receipts` (offline events) and `whatsapp_order_receipts` (conversation + confirm message) make retries and replays safe.
- **Fiscal records:** `eta_submissions` references its order or refund with `ON DELETE RESTRICT`, allows one non-rejected document per order (or refund) and document type through partial unique indexes, and stores the submitted document in a `json` column so the hashed bytes survive the round trip; `eta_device_chains` holds each POS device's receipt uuid chain.
- **Advisory locks:** `pg_advisory_xact_lock(hashtext(tenant_id))` serializes order-number allocation and audit-chain appends per tenant (one key, one lock order).

## 9. Deployment

| Env | URL | Vercel project | Deploys on | Database |
|---|---|---|---|---|
| Production | `serveos.tech` / `www.serveos.tech` | `serve-os` | push to `main` | Supabase prod (aws-1 pooler) |
| QA | `qa.serveos.tech` | `serve-os-qa` | push to `qa` | Supabase `ServeOs-qa` (aws-0 pooler) |

- **Migrations run in the build:** `vercel-build` = `tsx scripts/release-migrate.ts && next build`. It migrates only when `VERCEL_ENV=production`, so a production deploy of either project **is** a migration of its database; a failed migration fails the build. Preview deployments skip it because they typically share the production database.
- **Promote main to QA:** `git push origin main:qa`. A push to `main` also creates a Preview deployment on `serve-os-qa` that does not serve `qa.serveos.tech` and does not migrate, so QA's schema lags main until `qa` is promoted; the nightly `demo-reset` workflow migrates QA (from `main`) before re-seeding the demo tenants.
- **Deploy watch:** `.github/workflows/deploy-watch.yml` turns a push that never deploys, never reaches READY or never serves its SHA into a red run.
- **Scheduled jobs:** `vercel.json` registers two daily Vercel Cron entries, `/api/notifications/worker` (03:00 UTC: email outbox and WhatsApp status queue) and `/api/fiscal/worker` (03:30 UTC, a safety net). The ETA drain's working cadence is `.github/workflows/fiscal-worker.yml`, every 15 minutes, which needs the repo variable `FISCAL_WORKER_URL` and the secret `CRON_SECRET`. Other GitHub schedules: `reorder-check.yml` (05:00 UTC), `inventory-backfill.yml` and `demo-reset.yml` (04:00 UTC).
- **Backups:** nightly `pg_dump` of prod and QA to Cloudflare R2 at 03:00 UTC (`db-backup.yml`), quarterly restore drill (`db-restore-drill.yml`). Runbook: [backup-restore.md](../references/backup-restore.md). Full infrastructure map: [environments.md](../references/environments.md).
