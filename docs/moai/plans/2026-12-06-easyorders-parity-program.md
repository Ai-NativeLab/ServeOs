# ServeOS Commerce Transformation: Programme Plan

> **For agentic workers:** this is a programme plan, not a task-by-task implementation plan. It sequences 57 work packages. Before building any package, write its own design spec (`docs/moai/specs/`) and its own test-first implementation plan (`docs/moai/plans/`) with the brainstorm and write-plan skills, then execute that plan with subagent-driven-development or build. Checkboxes below track packages and their deliverables.

**Goal:** Bring ServeOS to feature parity with EasyOrders for online selling, while finishing the original operations roadmap and repairing shipped features that do not work end to end.

**Architecture:** A cross-vertical growth layer (tracking, promotions, missed orders, order protection) plus a fifth `online_store` vertical in `src/server/verticals/registry.ts`. Every external system sits behind a provider interface. All new tenant data follows the existing row-level security, audit and money rules.

**Tech stack:** Next.js 16 App Router, React 19, Drizzle and Postgres with row-level security, Electron POS, Resend, WhatsApp Cloud API, Supabase Storage and Realtime, Vitest, Playwright.

**Spec:** `docs/moai/specs/2026-12-06-easyorders-parity-and-roadmap-status-design.md`. Package IDs, the feature status table and the owner decisions (T1–T10) are defined there.

**Baseline:** `origin/main` at `dee83e9`. Latest migration is `0055`; PR #209 adds `0056`.

---

## How to use this plan

- **Order.** Phases run in order. Inside a phase, packages are listed in build order. The operations lane (section 6) runs alongside from Phase 1.
- **One package, one cycle.** Each package: issue, spec, plan, branch, PR. Follow the repository's ticket-to-PR rules.
- **Before writing code,** read the relevant guide in `node_modules/next/dist/docs/` (`AGENTS.md`): this Next.js version differs from older ones.
- **Every package is done only when** the items in section 7 hold.
- **No estimates** are given, by team rule.

## Dependency map

| Package | Needs first |
|---|---|
| R2 (WhatsApp alert part), R7 (phone code), G5 (follow-up), G11 | R3 |
| G2 | R1, R5 |
| G3, G9 | R12 |
| G4 | R1 |
| G5 | G4 |
| G6 | G5, R3; legal review for the shared score |
| G8 | O1 or R4 |
| G10, G13 | G3 |
| G14 | G1 |
| O2 (settlement layer) | O1 |
| S1 | R1, R5 |
| S2 | R5, R12 |
| S3 | S2 |
| S4 | S3, G4 |
| S5 | R6 |
| S6 | S1, G7 |
| S7 | S1, S6 |
| S8 | G2, G9 |
| S9 | G9 |
| S10 | S1, O1 |
| S11 | S3 |
| E1 | R6, S1 |
| E3 | E2 |
| E4 | R2 |
| E5 | G9, S4 |
| E7 | R6 |
| E8 | R7 |
| E10 | E2, S2 |

---

## Phase 0: Stabilise

Outcome: everything ServeOS already claims works, in Arabic, and the platform can charge for itself. Nothing in later phases is worth shipping before this.

### R12. Merge the storefront stack
- [ ] Review and merge PR #209 (`feature/192`, item promotional discounts, migration `0056`) into `main`
- [ ] Retarget and merge PR #201 (dashboard discount editor), then #202 (catalog display modes), then #203 (layout settings)
- [ ] Close issues #192–#195
- **Done when:** a merchant sets a sale price with a start and end date in the dashboard, the storefront shows the strikethrough price, and a stale cart price is refused with `price_changed`.

### R9. Open defects and trackers
- [ ] Merge CI PRs #208 (lint), #210 (e2e runner pin), #212 (workflow keepalive) and POS fix #188
- [ ] Fix purchasing bugs #158, #159, #160, #166
- [ ] Fix audit hash coverage #170
- [ ] Fix API validation bugs #176, #177
- [ ] Fix QA setup and pack issues #179, #180; work through QA scenarios #142–#149
- [ ] Verify Spec 3 against `main`, then close #106 and #108–#115; close #53 (ETA is merged); close #117, #125, #126 once the purchasing bugs are fixed
- **Done when:** the open issue list contains no defect against shipped features, and CI runs lint, tests and e2e on every PR.

### R1. Arabic storefront
- [ ] `src/lib/i18n/`: message dictionaries `en.ts` and `ar.ts` covering every storefront, cart, checkout, account and order-page string
- [ ] `src/proxy.ts`: set `x-locale` for the storefront surface from a shopper cookie, falling back to the tenant's `defaultLocale` (saved today, never read)
- [ ] `src/app/layout.tsx`: storefront renders `lang` and `dir` from that locale
- [ ] Language switch in the storefront header
- [ ] Use `nameAr` and Arabic descriptions as the primary text in Arabic, in `ProductCard.tsx`, `StorefrontMenu.tsx`, cart, `CheckoutForm.tsx`, delivery-area dropdown and `src/app/order/[token]/page.tsx`
- [ ] Checkout sends `locale` to `/api/orders` (the route already accepts it)
- [ ] Right-to-left pass on every storefront template under `src/app/_components/storefront/templates/`
- [ ] Playwright spec that completes an order in Arabic
- **Done when:** a shopper on an Arabic-default store sees no English interface text from landing to order confirmation, and the order records `ar`.

### R2. New-order alerts
- [ ] `order.placed` notification type in `src/server/notifications/schema.ts`, emitted from `placeOrder` for web and WhatsApp orders
- [ ] Dashboard: sound and browser notification on new orders, on any dashboard page, with a per-user toggle
- [ ] Web push: `push_subscriptions` table, subscribe flow in the dashboard, push handler in `public/sw.js`
- [ ] Email to the owner and managers (per-tenant toggle)
- [ ] POS: sound on the online-orders queue (`apps/pos/src/screens/OrdersQueue.tsx`)
- [ ] Optional WhatsApp message to the merchant's own number (after R3)
- **Done when:** with the dashboard closed, a new online order reaches the merchant's phone or desktop within ten seconds.

### R4. Offline payment proof
- [ ] Customer-facing upload path for a receipt image (extend `src/app/api/media-upload/route.ts`, which is staff-only today), with size and type limits
- [ ] `CheckoutForm.tsx`: image upload beside the reference field; `paymentProofUrl` sent with the order
- [ ] Dashboard payments queue shows the image
- [ ] Either make `bank` an orderable payment method or remove it from `src/server/payments/offline/types.ts`
- [ ] `src/app/order/[token]/page.tsx:227`: show the real payment method
- **Done when:** a wallet payment with a screenshot can be confirmed or rejected by the merchant from the image alone.

### R5. Store identity
- [ ] `generateMetadata` on the storefront: tenant name, tagline, logo as social preview, favicon
- [ ] PWA manifest uses the tenant's logo for icons (`src/server/tenancy/manifest.ts`)
- [ ] Merchant's `primaryColor` applied in `StorefrontShell.tsx` through a CSS variable, with a contrast check
- **Done when:** a shared store link previews with the store's name and logo, and the store renders in the merchant's colour.

### R6. Billing and plan enforcement
- [ ] Scheduled job that ends trials and moves unpaid subscriptions through `transition()`, with reminder emails before expiry
- [ ] Decide and implement the order cap: enforce through `checkUsage` with a grace band and an upgrade prompt, never by refusing a customer's order mid-checkout
- [ ] Enforce the staff limit in `src/server/auth/staff.ts` and the message limit in the WhatsApp sender
- [ ] Gate `custom_theme` (after S2) and `custom_domain` (after S5) through `requireFeature`
- [ ] Either implement quarterly, half-yearly and annual terms with their discounts in `src/server/billing/service.ts`, or remove them from `src/app/(marketing)/_lib/terms.ts`
- [ ] Self-serve upgrade from the dashboard: choose plan, receive invoice, pay by proof now and by gateway after O1
- [ ] SAR plan prices for Saudi tenants
- [ ] Fix platform MRR to count paid subscriptions only and keep history (`src/server/analytics/platform.ts`)
- **Done when:** a trial that is not paid loses paid features on its end date, and platform MRR equals the sum of confirmed invoices.

### R3. WhatsApp connect and status messages
- [ ] Dashboard connect flow in `src/app/dashboard/settings/whatsapp` that calls `linkAccount` (Meta embedded sign-up)
- [ ] Status messages for web and POS orders where a phone is known, not only WhatsApp-origin orders (`src/server/whatsapp/status-updates.ts:25`)
- [ ] Utility templates for messages outside the 24-hour window (#98; needs Meta Business Verification)
- [ ] Move the notifications worker off the daily Vercel cron to a scheduled workflow every few minutes, as `fiscal-worker.yml` does
- [ ] Fix #150 (prescription and dimensional products strand the customer in chat)
- **Done when:** a merchant connects a number without developer help, and a customer who ordered on the web gets a "confirmed" message within five minutes.

### R7. Customer accounts completion
- [ ] Password reset by email (#100) and email verification
- [ ] Phone code over WhatsApp, replacing `NoopOtpProvider` in `src/server/auth/otp.ts`
- [ ] Dashboard customer list includes guests (grouped by phone), is paginated, and opens a per-customer order history
- [ ] Enable and disable a customer from the dashboard
- **Done when:** a customer can recover an account alone, and the merchant can find any past buyer by phone.

### R8. Marketing truthfulness
- [ ] Remove or reword the table-QR promise in the hero until O6 ships
- [ ] Align plan terms and discounts with R6
- [ ] Review every "soon" chip against this plan
- **Done when:** every claim on `www` is true of production.

### R10. POS code signing
- [ ] Apple Developer ID signing and notarisation (`apps/pos/package.json` has `mac.identity: null`)
- [ ] Windows code-signing certificate
- [ ] Verify auto-update on both systems (`apps/pos/electron/updater.ts`)
- **Done when:** a fresh install shows no security warning and an older build updates itself on macOS.

### R13. Small completions
- [ ] Stock count screen in `src/app/dashboard/inventory` over the existing counts API
- [ ] Make the `pharmacist` role assignable in `src/app/dashboard/settings/staff/actions.ts`

### R11. Docs refresh
- [ ] Rewrite the status sections of `docs/ROADMAP.md` from the spec's section 3
- [ ] Update `CONTEXT.md`, `docs/requirements/functional.md`, `docs/README.md` (fiscal is implemented)
- [ ] Regenerate `docs/database/tables.md` and `docs/database/erd.md`
- [ ] Correct the plan table in `docs/prds/prd-high-serveos.md`
- [ ] Apply the reversals in the spec's section 2.1 to the documents it names

### Deadline lane (runs beside Phase 0)

### O4. ZATCA and Saudi readiness
In scope by owner decision (2026-12-06). The PRD records a 2027-02-01 deadline.
- [ ] Design spec that answers the open questions Q1–Q10 in `docs/prds/prd-high-zatca-einvoicing.md` with stated defaults, and covers Saudi readiness (SAR prices, Saudi address and VAT number fields, Arabic invoice text)
- [ ] ZATCA provider behind `FiscalProvider` in `src/server/fiscal` (non-Egyptian tenants get a no-op provider today): device onboarding (CSR, compliance and production certificates), UBL 2.1 invoice XML, invoice hash chain, ECDSA signature, QR code, reporting of simplified invoices and clearance of standard invoices, credit and debit notes
- [ ] Owner dashboard for ZATCA configuration and submissions, beside the ETA one in `src/app/dashboard/fiscal`
- [ ] QR and invoice details on the POS receipt and the storefront order page for Saudi tenants
- [ ] SAR plan prices (shared with R6)
- [ ] Run the compliance checks against the ZATCA sandbox
- **Done when:** a Saudi tenant's POS and online sales produce invoices that pass ZATCA sandbox compliance, and a refund produces a credit note.
- **Needs from the owner:** a ZATCA portal account and one-time password to issue real certificates; the sandbox needs neither.

### O3. ETA go-live
- [ ] Register a taxpayer profile and run the full flow against the ETA test environment
- [ ] Replace the soft-certificate signer with HSM or USB-token signing for B2B invoices (`src/server/fiscal/sign-invoice.ts`)
- [ ] First production tenant activated
- **Done when:** production receipts carry an ETA identifier that verifies on the ETA portal.

---

## Phase 1: Sell

Outcome: any ServeOS store can take online payment, run paid ads with measurable results, discount, and recover lost orders.

### O1. Payments and gateway (Spec 6)
- [ ] Confirm decision T2 and update `docs/ailab/specs/2026-07-24-payments-gateway-and-reconciliation-design.md`
- [ ] `PaymentGateway` interface in `src/server/payments/gateway`: create payment, capture, refund, parse webhook, fetch settlement
- [ ] Paymob provider with per-tenant credentials, stored encrypted, entered in `src/app/dashboard/settings/payment-methods`
- [ ] Checkout: card and wallet payment; webhook confirms and writes `order_payments`; `payment_gateway_events` dedupes
- [ ] Extend `payment_method` enum; refunds through the gateway
- [ ] Second provider (Kashier or Fawaterak) to prove the interface; BNPL providers after
- **Done when:** a shopper pays by card on a test store and the order shows as paid without merchant action.

### G1. Tracking and attribution
- [ ] `src/server/tracking`: per-tenant pixel settings (Meta, TikTok, Snap, Google Tag), with a dashboard page
- [ ] Storefront events: view, add to cart, start checkout, purchase, each with a shared event id
- [ ] Server-side relay for Meta Conversions API and TikTok Events API using the same event id
- [ ] Option to send the purchase event when the order is completed, not when placed
- [ ] Capture campaign parameters, referrer, landing page and a visitor id; store them on the order
- [ ] Source column and filter on the orders list
- **Done when:** a test purchase appears once in Meta's event tester from both browser and server, and the order shows its campaign.

### G2. Search engine basics
- [ ] Product and category slugs and real URLs (products open only through `?product=` today)
- [ ] Per-store, per-product and per-category metadata, with merchant overrides
- [ ] `sitemap.xml` and `robots.txt` per store; structured data for products, restaurants and local businesses
- [ ] Alternate-language links (after R1)
- **Done when:** a product URL shared in chat previews with its image and price, and the store's sitemap lists every published product.

### G3. Coupons and promotions
- [ ] `src/server/promotions`: coupon codes (percentage, fixed, free delivery), usage limits, date windows, minimum order, scope by product, category or branch
- [ ] Automatic offers: buy X get Y, happy hour, order-level thresholds
- [ ] Free-delivery threshold with a progress bar in the cart
- [ ] One discount calculation in `src/lib/order-totals.ts`, used by web, WhatsApp and POS
- [ ] POS: apply a coupon at the till; offline rules cached with the menu
- [ ] Fiscal: discounts appear correctly on ETA documents
- [ ] Reports: discount and coupon usage
- **Done when:** the same coupon gives the same total on the storefront and the POS, and the order records which promotion applied.

### G4. Checkout configuration
- [ ] `src/server/checkout-config`: field registry (key, label in both languages, placeholder, required, active, position); phone always on
- [ ] Optional fields: second phone, email, notes, national address
- [ ] Structured area list (governorate, then area) with a fee, importable from a default Egyptian list; works with the existing per-branch delivery areas
- [ ] `CheckoutForm.tsx` renders from the registry
- **Done when:** a merchant adds a required second-phone field and reorders fields without a deploy.

### G7. Order operations
- [ ] Search by name, phone and order number; filters by status, date, channel, payment and branch, server-side, beyond the newest 100
- [ ] Bulk status change
- [ ] Staff-only notes; assign an order to a staff member
- [ ] Edit an order's items and address before it is confirmed, with stock and audit handled
- [ ] Print an invoice and a packing slip from the dashboard
- [ ] Export orders to a spreadsheet file, logged as a sensitive read in the audit trail
- [ ] "Message customer on WhatsApp" link on each order
- **Done when:** a staff member can find, annotate, print and export fifty orders without opening each one.

### G5. Missed orders
- [ ] `src/server/missed-orders`: table with cart, form values, reason and source data
- [ ] Capture on a failed submit with a phone present, on validation errors, and on blocks from G6
- [ ] Dashboard list with one-click convert to order
- [ ] Follow-up message over WhatsApp (after R3) with a link that restores the cart
- [ ] Conversion rate shown with and without missed orders
- **Done when:** a checkout abandoned after the phone is entered appears in the dashboard and can be turned into an order.

### G11. Customer messaging
- [ ] Order confirmation and status messages by email and WhatsApp for every channel
- [ ] Opt-in capture at checkout; unsubscribe handling
- [ ] Segments (all buyers, repeat buyers, lapsed buyers) and one-off campaigns over WhatsApp templates and email, inside plan message limits
- **Done when:** a merchant sends an offer to past buyers who opted in, and can see deliveries and orders from it.

### G9. Catalog upgrades
- [ ] Several images per product, with ordering
- [ ] Archive in place of hard delete
- [ ] Bulk price and availability edit; spreadsheet import and export
- [ ] Reviews and ratings with moderation (`src/server/reviews`); only buyers can review
- [ ] "Tell me when it is back" on out-of-stock products
- **Done when:** a merchant uploads a catalog from a spreadsheet and a buyer's approved review shows on the product.

### G12. Thank-you page
- [ ] Merchant-editable confirmation content above the existing live order tracker
- [ ] Order confirmation page is reachable only with a valid order token

### G8. Deposits and payment rules
- [ ] Deposit as a percentage of the order, paid by gateway (O1) or proof (R4); remaining balance on delivery
- [ ] Fee or discount per payment method
- [ ] Fiscal and reporting treatment of deposits
- **Done when:** an order can require a 20% deposit and shows the balance due to the courier or cashier.

---

## Phase 2: Online seller

Outcome: a seller with no premises can sign up, design a store or a single landing page, ship through a courier, and be protected from refused cash-on-delivery orders.

### S1. `online_store` vertical
- [ ] Add the vertical and the new capabilities (`shipping`, `landingPages`, `orderProtection`) to `src/server/verticals/registry.ts`
- [ ] Terminology in both languages; `store` storefront template
- [ ] Onboarding path: the vertical picker gains "online store"; a seller gets one implicit branch
- [ ] Fulfilment by shipping zone in place of pickup and branch delivery
- [ ] Marketing page for the vertical (`src/app/(marketing)/_content/trades/`)
- **Done when:** a new seller registers, publishes a product and receives a shipped-to-address order without touching branch or opening-hours settings.

### S2. Theme engine and customizer
- [ ] `src/server/themes`: token set (colours, fonts, radius, spacing) injected as CSS variables (#196)
- [ ] Presets per vertical, at least five to start
- [ ] Dashboard customizer with live preview (#197)
- [ ] Gate by `custom_theme`
- **Done when:** a merchant switches preset and adjusts colours and fonts, seeing the storefront change before publishing.

### S5. Custom domains
- [ ] `src/server/domains`: add domain, show DNS records, verify, issue certificate through the host's domains API
- [ ] `src/middleware-routing.ts`: resolve unknown hosts against verified custom domains before falling through to marketing
- [ ] Gate by `custom_domain`
- **Done when:** a store answers on the merchant's own domain over HTTPS.

### S6. Shipping and couriers
- [ ] `src/server/shipping`: zones with fees, shipments, tracking numbers
- [ ] `CourierProvider` interface: create shipment, print waybill, cancel, track, parse status webhook
- [ ] Bosta and J&T providers with the merchant's own credentials
- [ ] Order statuses for the shipping path (`awaiting_pickup`, `in_delivery`, `delivered`, `returning`, `returned`) in `src/server/ordering/state-machine.ts`
- [ ] Send to courier, singly and in bulk; status sync from courier webhooks
- [ ] Returns: stock add-back, refund or cancellation, fiscal return document
- [ ] Customer order page shows the tracking link
- **Done when:** an order goes from confirmed to delivered through courier updates alone, and a refused parcel returns to stock.

### G6. Order protection
- [ ] `src/server/risk`: phone blocklist; maximum orders per phone per day; bot check at checkout
- [ ] Optional phone code over WhatsApp before an order is accepted
- [ ] Country and anonymiser blocking, off by default
- [ ] Per-tenant customer history beside each order (orders placed, delivered, refused)
- [ ] Shared delivery score, opt-in, hashed phone, after legal review (spec section 6.5)
- [ ] Blocked attempts recorded as missed orders with a reason
- **Done when:** a merchant sees "received 9 of 10 past orders" beside a new order and can block a number in one action.

### G10. Conversion tools
- [ ] Quantity offers and tiered prices per product
- [ ] Bundles with a bundle price and correct stock deduction
- [ ] Cross-sell suggestions in the cart and after the order
- [ ] Exit or idle offer with a coupon
- [ ] Low-stock badge from real stock; countdown from a real promotion end date; recent-orders popup from real orders with names withheld
- **Done when:** every urgency or social-proof element on a store can be traced to a real record.

### S3. Sections and pages
- [ ] `src/server/pages`: section types for the home page (banner, categories, product grid, reviews, questions and answers, text and image, video), with show, hide and reorder
- [ ] Custom pages and policy pages, linked in the footer
- **Done when:** a merchant rearranges the home page and publishes a returns policy page.

### S4. Landing pages
- [ ] Single-product page built from blocks, with the order form inline and a fixed buy button
- [ ] One-page checkout mode
- [ ] Each landing page has its own URL and tracking settings
- **Done when:** a seller runs an ad to a one-product page and takes an order without the shopper leaving that page.

### S8. Product feeds
- [ ] Catalog feeds for Meta, Google Merchant and TikTok, per store, refreshed on a schedule
- **Done when:** Meta Commerce Manager ingests a store's feed without errors.

### G14. Funnel analytics
- [ ] Visits, product views, buy clicks, checkout starts and orders per day and per product
- [ ] Conversion rate, delivered share, net revenue, source report
- [ ] A/B test of two landing pages
- **Done when:** a merchant can see where shoppers drop off and which campaign pays.

---

## Phase 3: Ecosystem

Outcome: ServeOS can be extended, automated and priced the way online sellers expect.

### E1. Per-order wallet plan
- [ ] `src/server/wallet`: prepaid balance, per-order charge, transaction log, top-up by proof or gateway
- [ ] A debt allowance; when exceeded, order details lock in the dashboard while the storefront keeps taking orders
- [ ] Plan type on `plans`; offered to the `online_store` vertical (decision T3)
- **Done when:** a seller on the wallet plan is charged per confirmed order and can top up without staff help.

### E8. Onboarding upgrades
- [ ] Google sign-in; phone code at sign-up
- [ ] Store profile questions that pick a starting theme or landing page
- [ ] Setup checklist extended with theme, brand, domain, payments and tracking

### E2. Public API and webhooks
- [ ] `src/server/public-api`: API keys per tenant with scopes, rate limiting, audit
- [ ] Endpoints for products, categories, orders, customers and shipping zones
- [ ] `src/server/webhooks`: outbound events (order created, status changed, payment confirmed), signed, with a delivery log and retries
- [ ] Published reference under `docs/api/`
- **Done when:** an outside script creates a product and receives an order event.

### E3. Sheets and automation
- [ ] Orders pushed to a Google Sheet
- [ ] Documented webhook recipes for automation tools

### E6. Custom staff roles
- [ ] Tenant-defined roles composed from the existing permissions in `src/server/rbac/permissions.ts`
- [ ] Active sessions list with sign-out

### E4. Merchant mobile app
- [ ] Installable dashboard with web push (from R2), tuned for a phone
- [ ] Store-listed iOS and Android app wrapping the dashboard, with native push (decision T6)

### E5. AI
- [ ] `src/server/ai`: product descriptions in both languages; catalog import from a photo or file of a menu or price list
- [ ] Landing page draft from a product and a short brief
- [ ] Dashboard assistant for common tasks
- [ ] An MCP server over the public API

### S9. Store import
- [ ] `src/server/imports`: import from a spreadsheet, Shopify, WooCommerce, and EasyOrders through the merchant's own API key
- **Done when:** a seller moves a catalog with variants and images from another platform in one run.

### S7. Dropshipping connectors
- [ ] `DropshipProvider` interface: import products, forward orders, sync status
- [ ] One provider first, chosen with decision T10

### E7. Referral programme
- [ ] Referral links, attribution, and commission paid as credit

### G13. Loyalty and store credit
- [ ] `src/server/loyalty`: points earned and redeemed on web and POS
- [ ] Store credit balance, completing the refund-to-credit stub in the POS refund flow

### S10. Countries and currencies
- [ ] Country selector and country-specific address fields at checkout
- [ ] Display currency per shopper country

### S11. Blog
- [ ] Posts under each store, built on S3

### E9. Education and changelog
- [ ] Tutorial library, a public feature board and an announcements channel

### E10. Developer platform
- [ ] Third-party themes and an app install handshake, on top of E2 and S2

---

## 6. Operations lane (alongside Phases 1 to 3)

The original roadmap's remaining items, for the customers ServeOS already serves.

### O2. Reconciliation (Spec 7)
- [ ] `reconciliation_runs` and `reconciliation_exceptions`; order-to-tender integrity and drawer layers
- [ ] Settlement matching after O1

### O6. Restaurant hospitality (P6)
- [ ] `dine_in` fulfilment type; floor plan and tables; table-QR ordering
- [ ] Kitchen display and kitchen printing
- [ ] Reservations (the `reservations` plan flag is false on every plan today)

### O7. POS hardware and backlog
- [ ] Receipt printer, cash-drawer kick, barcode scanner, scale, customer display
- [ ] One-tap unavailable toggle; time clock and tips; delivery dispatch; integrated card terminals after O1

### O8. Timber and tax
- [ ] Quote flow (#102); per-line tax classes (#104)

### O9. Reporting completion
- [ ] Cost of goods and margin reports; exports; rollup tables (#43)

### O10. Admin console refresh
- [ ] Issues #82 and #88

---

## 7. Definition of done for every package

- [ ] Its own spec and plan exist under `docs/moai/` and the spec was reviewed
- [ ] New tenant tables have `tenant_id`, FORCE row-level security and an isolation test that runs as a non-superuser
- [ ] Every mutating service emits an audit event; the audit coverage test passes
- [ ] Plan limits and features are checked through `src/server/entitlements` only
- [ ] All user-facing text exists in Arabic and English and is checked right-to-left
- [ ] Money goes through `src/lib/order-totals.ts`
- [ ] Vitest and Playwright cover the main path and the main failure
- [ ] `npm run test`, typecheck, lint and the migration-drift check pass in CI
- [ ] Verified on QA (`qa.serveos.tech`) before production
- [ ] `docs/requirements/functional.md`, `CONTEXT.md` and this plan's checkboxes are updated
- [ ] The marketing site claims the feature only after it is in production

## 8. Progress

| Track | Packages | Done |
|---|---|---|
| R: repair | 13 | 0 |
| O: original roadmap | 9 | 0 |
| G: growth layer | 14 | 0 |
| S: online seller | 11 | 0 |
| E: ecosystem | 10 | 0 |
| **Total** | **57** | **0** |
