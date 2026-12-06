# ServeOS Commerce Transformation: EasyOrders Parity and Roadmap Status

**Date:** 2026-12-06
**Status:** Direction approved by the owner on 2026-12-06 (ZATCA in scope; every shipped feature that does not work end to end to be completed). Decisions T2–T10 still carry defaults
**Code baseline:** `origin/main` at `dee83e9` (2026-11-15). Nothing has merged since.
**Companion plan:** `docs/moai/plans/2026-12-06-easyorders-parity-program.md`

This document does three jobs:

1. **Status report.** Every ServeOS feature, checked against the code, and cross-referenced with EasyOrders.
2. **Unfinished original plan.** What `docs/ROADMAP.md` and the vertical platform roadmap promised and has not shipped.
3. **Additions.** The work packages that take ServeOS to EasyOrders parity, and the earlier decisions this reverses.

Each work package below is a sub-project. It gets its own design spec and implementation plan under `docs/moai/` when it starts, as `docs/ROADMAP.md` already requires. Where this file and `docs/ROADMAP.md` disagree on status, this file is newer and was checked against code.

---

## 1. Background

### 1.1 What EasyOrders is

EasyOrders is an Egyptian no-code online store builder for cash-on-delivery sellers, most of whom drive traffic with paid social ads. It also operates in Morocco and Algeria.

- **Age:** live since late 2022; the UK company was incorporated on 2022-12-01. It is about four years old.
- **Team and funding:** one founder-developer on record; no funding found.
- **Pricing:** $0.04 per order with no subscription, or $100 a month flat. It was 0.50 EGP per order in 2023 and $0.02 from October 2023 until it doubled in October 2025.
- **Scale, self-reported:** 150K orders a day. Their cumulative figures imply about 117K a day on average, which is consistent.
- **Scale, independent:** StoreLeads detects 14,473 live stores (up 49% in a year). Similarweb estimates 8.4M monthly visits to their storefront domain.
- **Revenue:** not published. Our estimate is $1–2M a year, with a ceiling of $2.2M if every order paid the per-order fee. Treat this as low confidence.

### 1.2 What ServeOS is today

ServeOS is a multi-tenant operations platform for businesses with premises, in four verticals (restaurant, retail, pharmacy, timber). Its strengths are the offline-first POS, inventory with recipes, purchasing, the tamper-evident audit log and ETA fiscal support. Its online storefront is thin, and several shipped features do not work end to end (section 3).

### 1.3 Evidence base

| Source | Method | Date |
|---|---|---|
| ServeOS code | Two line-by-line audits of `origin/main`, plus spot checks | 2026-11-30, rechecked 2026-12-06 |
| ServeOS roadmap | All roadmap docs, PRDs, specs, 52 open issues, merged PRs | 2026-11-30, issues rechecked 2026-12-06 |
| EasyOrders, seen | A real browser on five live stores, the registration form, theme gallery | 2026-11-30 |
| EasyOrders, bundle | Their public dashboard script and translation strings, read but not seen running | 2026-11-30 |
| EasyOrders, docs | Their site, API docs, theme docs, public roadmap board, Telegram channel | 2026-11-28 to 2026-11-30 |

Not verified: the logged-in EasyOrders dashboard (no account was created), the ServeOS GitHub project board (not readable with the login used), and ServeOS production data.

---

## 2. Design decision: how ServeOS transforms

Three shapes were considered.

| Option | What it means | Verdict |
|---|---|---|
| A. Bolt-on | Add only the features that suit the four existing verticals | Rejected: leaves out couriers, landing pages and themes, which is most of what EasyOrders sells |
| **B. Growth layer plus a fifth vertical** | Add a cross-vertical growth layer, and a new `online_store` vertical for sellers without premises | **Chosen** |
| C. Separate product | Build an EasyOrders competitor as its own codebase | Rejected: duplicates tenancy, billing, ordering and catalog |

Option B fits the existing architecture. `src/server/verticals/registry.ts` already switches capabilities, terminology and the storefront template per vertical. The online seller becomes one more entry, and features such as pixels, coupons and missed orders are built once and serve all five.

The result is one platform with two kinds of customer:

- **Operations customers** (restaurant, retail, pharmacy, timber): POS, inventory and purchasing, now with a storefront that converts.
- **Online sellers** (new): storefront, landing pages, couriers and cash-on-delivery protection, with inventory and POS available when they open premises.

### 2.1 Earlier decisions this reverses

Each of these is written into an existing document, which must be updated when the matching package starts.

| Earlier decision | Where it is written | Now |
|---|---|---|
| "No Shopify-style section editor"; one template per vertical | `docs/superpowers/specs/2026-07-13-vertical-storefront-templates-design.md` | Reversed: packages S2, S3, S4 |
| Carrier shipping and shipping-specific order states out of scope | same spec | Reversed: S6 |
| Third-party delivery integrations out of scope | `docs/superpowers/specs/2026-07-14-vertical-platform-roadmap.md` | Reversed for couriers: S6 |
| Native mobile apps out of scope | same roadmap; `docs/prds/prd-high-serveos.md` §15 | Reversed for a merchant app: E4 |
| Promotions and combos engine beyond manual discounts out of scope | `docs/prds/prd-high-serveos.md` §15 | Reversed: G3 |
| Loyalty, store credit and gift cards out of scope | same PRD | Reversed: G13 |
| Abandoned-cart capture out of scope | `docs/adham-ai/specs/2026-06-16-serveos-ordering-core-design.md` | Reversed: G5 |
| Marketing broadcasts and cart nudges excluded from WhatsApp v1 | `docs/superpowers/specs/2026-07-28-whatsapp-ordering-design.md` | Reversed: G5, G11 |
| "Any LLM" excluded from WhatsApp v1 | same spec | Reversed outside the bot: E5 |
| Ratings and reviews dropped | `docs/adham-ai/specs/2026-07-10-storefront-premium-polish-design.md` | Reversed: G9 |
| CSV and PDF export out of scope | `docs/prds/PRD-002-feature-cross-channel-reporting.md` | Reversed: G7, O9 |
| Multi-currency within a tenant out of scope | `docs/prds/prd-high-serveos.md` §15 | Reversed for the seller vertical: S10 |

### 2.2 What is deliberately not copied

| EasyOrders feature | Why not | What ServeOS builds instead |
|---|---|---|
| Cloaking (shows ad reviewers a different product) | It exists to evade Meta, TikTok and Snap ad review, and puts merchants' ad accounts and our domains at risk | Nothing |
| Fake visitor counts, fake stock counts, fake countdown timers, a sales popup driven by a list of invented names | They state things to shoppers that are false | Real low-stock badges, countdowns tied to a real promotion end date, and a recent-orders popup that uses real orders only (G10) |
| Shadow-accept as the default for every failed order | Telling a blocked shopper the order succeeded is acceptable for suspected bots, not for a real customer with a typo | Missed orders are recorded for every failure; the fake success page is used only for the bot and blocklist reasons (G5, G6) |

---

## 3. Status report: the original ServeOS plan

### 3.1 Numbered specs (`docs/ROADMAP.md`)

`docs/ROADMAP.md` is dated 2026-07-24 and marks only Spec 1 and Spec 8 parts A and B as done. The real position:

| Spec | Title | ROADMAP.md says | Actual | What remains | Package |
|---|---|---|---|---|---|
| 1 | Sale and Tender | Done | Done | None | — |
| 2 | Shifts and Cash Drawer | Spec drafting | Done (PR #27) | None | — |
| 3 | Refunds and Sales History | Spec drafting | Done (PR #116) | Nine milestone issues still open (#106, #108–#115); verify and close | R9 |
| 4 | Audit and Fingerprint Log | Spec written | Done (PR #24) | Bug #170: the hash covers 9 of the row's 15 columns | R9 |
| 5 | Notifications and Email | Spec drafting | Done (PR #96) | Worker runs once a day (`vercel.json`) | R3 |
| 6 | Payments and Gateway | Parked | **No code** | Everything. Parked since 2026-07-24 | O1 |
| 7 | Transaction Reconciliation | Spec written | **Not built** | `reconciliation_runs` does not exist; only drawer variance from Spec 2 | O2 |
| 8 | Inventory and Recipes | Parts A/B built | Done (PR #127) | Stock counts have an API but no dashboard screen | R13 |
| 9 | Suppliers and Purchasing | Spec written | Done (PRs #133, #153) | Bugs #158–#160, #166; trackers #117, #125, #126 open | R9 |
| 10 | Cross-Channel Reporting | Spec written | Done (PR #92) | No cost or margin reports, no exports; rollups deferred (#43) | O9 |
| 11 | ETA e-Invoicing | Spec drafting | Built (PR #198) | Never run against the ETA test environment; B2B signing needs a real e-seal; tracker #53 still open | O3 |

### 3.2 Vertical platform roadmap (P1–P6)

| Item | Status | What remains | Package |
|---|---|---|---|
| P1 Online payments | Parked (same work as Spec 6) | Everything | O1 |
| P2 Customer accounts | Done (PR #99) | Password reset (#100), email verification, phone OTP | R7 |
| P3 Pharmacy prescriptions | Done (PR #103) | The `pharmacist` role cannot be assigned from the dashboard | R13 |
| P4 Timber | Done (PR #101) | Quote flow (#102); per-line tax classes (#104) | O8 |
| P5 Retail completeness (#58) | Blocked on P1 | Promo codes, carrier shipping, wishlists, barcode | G3, S6, O7 |
| P6 Restaurant hospitality (#59) | Blocked on P1 | Dine-in, tables, table-QR ordering, kitchen display, reservations, loyalty | O6, G13 |

### 3.3 Other tracks

| Track | Status | What remains | Package |
|---|---|---|---|
| WhatsApp ordering (phases 1–3) | Back end built | No merchant connect flow: `linkAccount` has no caller outside tests and a sandbox script. Templates (#98) wait on Meta Business Verification. Bug #150 | R3 |
| Storefront enhancements (#191–#197) | #191 merged | #192–#195 are in stacked open PRs (#209, #201, #202, #203). #196 and #197 have no code | R12, S2 |
| POS backlog items 3–10 | Not started | Dine-in and tables, kitchen display and printing, peripheral hardware, loyalty, promotions, "86" toggle, time clock and tips, delivery dispatch | O6, O7, G3, G13 |
| POS installers | Auto-update built | Builds are not code-signed, so macOS cannot auto-update and both systems warn on install | R10 |
| ZATCA (Saudi e-invoicing) | PRD only | All code. The PRD records a hard deadline of 2027-02-01. No Saudi readiness spec; no SAR plan prices | O4 |
| Admin console UI (#82, #88) | Open | Visual refresh | O10 |
| QA pack (#142–#150, #176, #177, #179, #180) | Open | Test scenarios and four defects | R9 |
| CI (#207, #211) | PRs open (#208, #212, #210) | Merge | R9 |

### 3.4 Platform gaps found by the audit

These are not on any roadmap. They are places where the product does not do what its own settings, plans or marketing say.

| Area | Finding | Evidence | Package |
|---|---|---|---|
| Storefront language | Always English and left-to-right. Only the marketing site receives a locale. Arabic names appear as a second line; cart, checkout and the order page use English names only | `src/proxy.ts:19-47`, `src/app/layout.tsx:19` | R1 |
| New-order alerts | A merchant learns of an online order only if the dashboard or POS queue is open. No sound, browser notification, email or WhatsApp | `src/app/dashboard/orders/OrdersTable.tsx` | R2 |
| Payment proof | Checkout collects a typed reference only. The dashboard "view screenshot" link is never populated. `bank` is a method type that cannot be ordered with | `src/app/checkout/CheckoutForm.tsx`, `src/server/payments/offline/types.ts:1` | R4 |
| Payment label | The order page prints "Cash" for every payment method | `src/app/order/[token]/page.tsx:227` | R4 |
| Store identity | Every storefront is titled "ServeOS". The merchant's primary colour reaches only the PWA manifest | `src/app/layout.tsx:7-10`, `src/app/manifest.webmanifest/route.ts:9` | R5 |
| Trial expiry | Nothing ever ends a trial: `transition()` has no caller | `src/server/subscription/service.ts:40` | R6 |
| Plan limits | The monthly order cap is deliberately not enforced; staff and message caps are not enforced | `src/server/ordering/service.ts:731` | R6 |
| Plan features | `custom_domain` and `custom_theme` are sold on the pricing page and never checked | `src/server/subscription/plans.seed.ts` | R6, S2, S5 |
| Plan terms | The three-month minimum and the half-yearly and annual discounts are pricing-page copy only; an invoice is always one month | `src/server/billing/service.ts:41` | R6 |
| Paid sign-up | Paid plans lead to an enquiry form, then a manual invoice and proof | `src/server/enquiries/service.ts` | R6 |
| Platform MRR | Counts trialing subscriptions at list price | `src/server/analytics/platform.ts:24-41` | R6 |
| Marketing copy | The hero promises ordering by table QR; the product has one storefront QR and no dine-in | `src/server/ordering/schema.ts:8` | R8 |
| Customers list | Shows registered accounts only (maximum 100), never guests; `disabled` can be enforced but never set | `src/app/dashboard/customers/page.tsx` | R7 |
| Stale docs | `CONTEXT.md`, `docs/requirements/functional.md` and `docs/README.md` say fiscal is not implemented; `docs/database/tables.md` is ten migrations behind | — | R11 |

---

## 4. Feature status cross-referenced with EasyOrders

Status words: **Ahead** (built, and EasyOrders has no equivalent), **Built**, **Partial**, **Broken** (code exists but does not work end to end), **In PR** (open, unmerged), **Parked**, **Missing**, **Excluded** (section 2.2).

EasyOrders evidence: (seen), (bundle) or (docs), as defined in section 1.3.

### 4.1 Storefront and design

| # | Capability | EasyOrders | ServeOS today | Status | Package |
|---|---|---|---|---|---|
| 1.1 | Arabic storefront with right-to-left layout | Arabic-native (seen). A two-language store is still a request, 50 votes (docs) | English-only interface | Broken | R1 |
| 1.2 | Store title, description, social preview | SEO settings (bundle) | Every store is "ServeOS" | Missing | R5 |
| 1.3 | Brand colour applied to the store | 22 palette variables (docs) | Saved, not applied | Broken | R5 |
| 1.4 | Themes | 144 demo stores on 18 base themes, all free (seen) | One fixed template per vertical; issues #196, #197 | Missing | S2 |
| 1.5 | Home page sections | 24 section types, drag and drop (docs) | None | Missing | S3 |
| 1.6 | Landing pages and funnels | Single-page product with inline order form (seen) | None | Missing | S4 |
| 1.7 | Custom pages, policies | Pages and policies (bundle) | None | Missing | S3 |
| 1.8 | Blog | Shipped (docs) | None | Missing | S11 |
| 1.9 | Custom domain | Connect your own (docs) | Column and flag only; routing is subdomain-only | Broken | S5 |
| 1.10 | Catalog layout modes | Per theme (seen) | PRs #202, #203 | In PR | R12 |
| 1.11 | Banners | Section (seen) | Scheduled banners with links | Built | — |
| 1.12 | Storefront search | Per theme (seen) | Name and brand search (shop template) | Built | — |
| 1.13 | Installable store (PWA) | None (seen) | Per-tenant manifest; generic icons; no offline cache | Ahead | R5 |
| 1.14 | Search engine basics | Slugs; meta descriptions planned (docs) | No sitemap, robots file, structured data or product URLs | Missing | G2 |

### 4.2 Catalog

| # | Capability | EasyOrders | ServeOS today | Status | Package |
|---|---|---|---|---|---|
| 2.1 | Variants and options | Dropdown, buttons, colour (docs) | Variants for shop verticals; modifiers for restaurants | Built | — |
| 2.2 | Several images per product | Gallery (seen) | One image | Missing | G9 |
| 2.3 | Sale price with strikethrough | Yes (seen) | PRs #209, #201 | In PR | R12 |
| 2.4 | Reviews and ratings | Yes, with a dashboard queue (seen, bundle) | None | Missing | G9 |
| 2.5 | Quantity offers | Per product (seen) | None | Missing | G10 |
| 2.6 | Bundles | In funnels; store bundles planned (docs) | None | Missing | G10 |
| 2.7 | Cross-sell, upsell, downsell | Cart carousel (seen); post-order page, exit-intent coupon (bundle) | None | Missing | G10 |
| 2.8 | Archive, bulk edit, spreadsheet import and export | Requested, not shipped (docs) | Hard delete; a publish flag; no spreadsheet tools | Missing | G9 |
| 2.9 | Restock alerts and pre-order | Planned (docs) | None | Missing | G9 |
| 2.10 | Product feeds to Meta, Google, TikTok | Yes (bundle) | None | Missing | S8 |
| 2.11 | Import from Shopify or WooCommerce | Yes (bundle) | None | Missing | S9 |
| 2.12 | Dropshipping networks | Eight (bundle) | None | Missing | S7 |
| 2.13 | Stock control | A quantity and a stop-selling switch (docs) | Ledger, lots, expiry, recipes, transfers, several locations | Ahead | — |
| 2.14 | Per-branch price and availability | None | Built | Ahead | — |
| 2.15 | Prescriptions, cut-to-size pricing, modifiers | None | Built | Ahead | — |

### 4.3 Checkout and payments

| # | Capability | EasyOrders | ServeOS today | Status | Package |
|---|---|---|---|---|---|
| 3.1 | Guest checkout | Yes (seen) | Yes | Built | — |
| 3.2 | Configurable checkout fields | Field registry with label, placeholder, required, order (seen) | Fixed fields | Missing | G4 |
| 3.3 | Area chosen from a list, with a fee | One flat list of areas and costs (seen) | Per-branch delivery areas with fee, minimum and delivery time | Built | G4 |
| 3.4 | Pickup, delivery, scheduled slots | None | Built | Ahead | — |
| 3.5 | Cash on delivery | Yes (seen) | Yes | Built | — |
| 3.6 | Transfer with receipt image | Sender number and image upload (seen) | Typed reference only | Broken | R4 |
| 3.7 | Online payment gateways | Twelve, merchant's own credentials (bundle) | None | Parked | O1 |
| 3.8 | Buy now, pay later | Tabby, Tamara (bundle) | None | Missing | O1 |
| 3.9 | Deposit on an order | Planned, top request at 105 votes (docs) | None | Missing | G8 |
| 3.10 | Coupon codes | Yes (seen) | None | Missing | G3 |
| 3.11 | Free-delivery threshold | Progress bar in cart (seen) | Minimum order per area only | Missing | G3 |
| 3.12 | Fee or discount per payment method | Yes (seen) | None | Missing | G8 |
| 3.13 | Customer order tracking page | Requested, 35 votes (docs) | Live status, receipt, cancel while pending | Ahead | — |
| 3.14 | Custom thank-you page | Rich text (seen) | Fixed | Missing | G12 |
| 3.15 | Dine-in and table ordering | None | Not built, though the marketing site promises it | Missing | O6 |

### 4.4 Orders and operations

| # | Capability | EasyOrders | ServeOS today | Status | Package |
|---|---|---|---|---|---|
| 4.1 | Order status workflow | 14 statuses, including courier and refund states (docs) | 8 statuses, state machine, event history | Built | S6 |
| 4.2 | Bulk status change | Yes (bundle) | None | Missing | G7 |
| 4.3 | Staff notes, assignment, editing an order | Notes (bundle) | Customer note only | Missing | G7 |
| 4.4 | Search and filters | Advanced filters in progress (docs) | Status tabs on the newest 100; sales history filters | Partial | G7 |
| 4.5 | Print invoice or packing slip | Top request, 74 votes; waybills via couriers (docs) | POS receipt reprint only | Missing | G7 |
| 4.6 | Export orders | Google Sheets push (bundle) | None | Missing | G7 |
| 4.7 | New-order alerts | Mobile app push (seen) | None | Missing | R2 |
| 4.8 | Missed orders | Captured on a failed submit, one-click convert (bundle) | None | Missing | G5 |
| 4.9 | Blocklist, order limits per phone, phone code at checkout | Yes (bundle) | None | Missing | G6 |
| 4.10 | Delivery score per customer phone | Across all their stores (seen) | None | Missing | G6 |
| 4.11 | Courier integrations | 21 couriers (bundle) | None | Missing | S6 |
| 4.12 | Returns from delivery | Statuses (docs) | None | Missing | S6 |
| 4.13 | Refunds | Statuses (docs) | Full and partial refunds, restock, audit | Ahead | — |
| 4.14 | "Confirm on WhatsApp" from an order | Yes (bundle) | None | Missing | G7 |
| 4.15 | Point of sale | None | Offline-first desktop POS, shifts, X and Z reports | Ahead | — |
| 4.16 | Purchasing and suppliers | None (a separate ERP product) | Built | Ahead | — |

### 4.5 Customers and marketing

| # | Capability | EasyOrders | ServeOS today | Status | Package |
|---|---|---|---|---|---|
| 5.1 | Customer accounts | In progress (docs) | Email and password, order history; no reset or verification | Partial | R7 |
| 5.2 | Customer list | Basic (bundle) | Registered accounts only | Partial | R7 |
| 5.3 | Tracking pixels and server-side events | Meta, TikTok, Snap, Google Tag (seen) | None | Missing | G1 |
| 5.4 | Campaign source on each order | Yes, plus pages visited (docs) | None | Missing | G1 |
| 5.5 | Ordering by WhatsApp chat | None | Bot back end built; merchants cannot connect it | Broken | R3 |
| 5.6 | Order updates to the customer | Notifications; paid WhatsApp app (bundle) | WhatsApp-origin orders only, once a day; tax receipt email | Partial | R3, G11 |
| 5.7 | Campaigns and retargeting | Menu item (bundle) | None | Missing | G11 |
| 5.8 | Loyalty and store credit | Requested (docs) | Refund-to-credit stub only | Missing | G13 |
| 5.9 | Referral and affiliate links | Yes (bundle) | None | Missing | E7 |
| 5.10 | Urgency and social proof | Fake counters and popup (seen) | None | Excluded | G10 |
| 5.11 | Cloaking | Paid app (docs) | None | Excluded | — |

### 4.6 Analytics

| # | Capability | EasyOrders | ServeOS today | Status | Package |
|---|---|---|---|---|---|
| 6.1 | Sales and operations reports | Basic (bundle) | 21 reports across channels, branches, cashiers, inventory, purchasing | Ahead | — |
| 6.2 | Funnel analytics | Visits, buy clicks, checkout starts, conversion, delivered share (bundle) | None | Missing | G14 |
| 6.3 | A/B tests | Yes (bundle) | None | Missing | G14 |
| 6.4 | Cost and margin | An expense field and net revenue (docs) | None | Missing | O9 |
| 6.5 | Report exports | Sheets (bundle) | None | Missing | O9 |

### 4.7 Platform

| # | Capability | EasyOrders | ServeOS today | Status | Package |
|---|---|---|---|---|---|
| 7.1 | Sign-up | One form or Google, then a WhatsApp code (seen) | One form, store live at once, no verification | Built | E8 |
| 7.2 | Pricing | Prepaid wallet, per-order fee, or flat monthly (seen) | Four subscription plans with the gaps in section 3.4 | Partial | R6, E1 |
| 7.3 | Paying for the platform | Self-serve top-up (bundle) | Enquiry form and manual invoice | Partial | R6 |
| 7.4 | Staff permissions | Per-section checkboxes, about 36 sections (bundle) | Three assignable fixed roles, 28 permissions | Partial | E6 |
| 7.5 | Audit trail | Login sessions (bundle) | Hash-chained log of every change | Ahead | — |
| 7.6 | Public API and webhooks | Yes (docs) | None | Missing | E2 |
| 7.7 | Google Sheets and automation | Sheets (bundle) | None | Missing | E3 |
| 7.8 | Merchant mobile app | iOS and Android (seen) | None | Missing | E4 |
| 7.9 | AI | Page and product generation, an assistant; an MCP server planned (seen, docs) | None | Missing | E5 |
| 7.10 | Several countries and currencies | Currency choice, Saudi address field (seen) | One currency per tenant | Missing | S10 |
| 7.11 | Tax authority e-invoicing | None | ETA built, not yet live | Ahead | O3 |
| 7.12 | Several branches | None | Built | Ahead | — |
| 7.13 | Merchant education and public roadmap | Academy, Telegram, feature board (seen) | None | Missing | E9 |

### 4.8 Totals

89 capabilities compared.

| Status | Count | Meaning for the plan |
|---|---|---|
| Ahead | 13 | Keep; these are the reasons a merchant picks ServeOS |
| Built | 8 | At parity |
| Partial | 7 | Finish |
| Broken | 5 | Repair first |
| In PR | 2 | Merge |
| Parked | 1 | Unpark (payments) |
| Missing | 51 | Build |
| Excluded | 2 | Not copied |

So ServeOS is at or ahead of parity on 21 of 89, has 15 started but unfinished, and has 51 to build. The 51 are concentrated in storefront design, conversion tools, order protection, shipping and the platform ecosystem.

---

## 5. Work packages

Five tracks. Order and dependencies are in the companion plan.

### Track R: repair what is shipped

| ID | Package | Outcome |
|---|---|---|
| R1 | Arabic storefront | Shopper can use the whole storefront, checkout and order page in Arabic, right to left, with a language switch; the order records its locale |
| R2 | New-order alerts | The merchant is alerted by sound, browser notification, email and optional WhatsApp within seconds of an online order |
| R3 | WhatsApp connect and status messages | A merchant connects a WhatsApp number from the dashboard; status messages go to customers of every channel and are sent within minutes |
| R4 | Offline payment proof | Customer uploads a receipt image; the merchant sees it; bank transfer works or is removed; the order page names the real payment method |
| R5 | Store identity | Each store has its own title, description, social preview, icons and brand colour |
| R6 | Billing and plan enforcement | Trials end, limits and paid features are enforced, paid plans can be bought without an enquiry, terms match the pricing page, MRR is correct |
| R7 | Customer accounts completion | Password reset, email verification, phone code, guests in the customer list, enable and disable |
| R8 | Marketing truthfulness | The marketing site promises only what ships |
| R9 | Open defects and trackers | Listed bugs fixed, CI PRs merged, stale trackers closed |
| R10 | POS code signing | Signed installers on macOS and Windows; auto-update works on both |
| R11 | Docs refresh | Roadmap, context, requirements, tables and PRDs match the code |
| R12 | Merge the storefront stack | PRs #209, #201, #202, #203 on `main` |
| R13 | Small completions | Stock count screen; assignable pharmacist role |

### Track O: finish the original roadmap

| ID | Package | Outcome |
|---|---|---|
| O1 | Payments and gateway (Spec 6) | Online card and wallet payment through the merchant's own gateway account; Paymob first |
| O2 | Reconciliation (Spec 7) | Daily close across channels, with settlement matching once O1 is live |
| O3 | ETA go-live | Receipts and invoices accepted by the tax authority in production |
| O4 | ZATCA and Saudi readiness | Saudi e-invoicing, SAR prices, a Saudi readiness spec |
| O6 | Restaurant hospitality (P6) | Dine-in, tables, table-QR ordering, kitchen display and printing, reservations |
| O7 | POS hardware and backlog | Receipt printer, cash drawer, barcode scanner, scale, customer display, "86" toggle, time clock and tips, delivery dispatch |
| O8 | Timber and tax | Quote flow (#102); per-line tax classes (#104) |
| O9 | Reporting completion | Cost and margin, exports, rollups (#43) |
| O10 | Admin console refresh | Issues #82, #88 |

P5 (retail completeness, #58) has no package of its own: G3, S6 and O7 cover it.

### Track G: growth layer for every vertical

| ID | Package | Outcome |
|---|---|---|
| G1 | Tracking and attribution | Meta, TikTok, Snap and Google tags; server-side purchase events; campaign source stored on every order |
| G2 | Search engine basics | Product and category URLs, metadata, sitemap, robots file, structured data |
| G3 | Coupons and promotions | Coupon codes, automatic offers, free-delivery threshold; on web, WhatsApp and POS |
| G4 | Checkout configuration | Merchant-configurable fields and a structured area list |
| G5 | Missed orders | Failed and abandoned order attempts are captured, listed, converted with one click, and followed up |
| G6 | Order protection | Blocklist, per-phone limits, phone code, bot check, and a delivery score per phone |
| G7 | Order operations | Bulk actions, staff notes, assignment, editing, search, printing, export |
| G8 | Deposits and payment rules | Deposit as a share of the order; fee or discount per payment method |
| G9 | Catalog upgrades | Image gallery, reviews, archive, bulk edit, spreadsheet import and export, restock alerts |
| G10 | Conversion tools | Quantity offers, bundles, cross-sell, exit offers, honest urgency |
| G11 | Customer messaging | Order confirmations on every channel; opt-in lists; campaigns |
| G12 | Thank-you page | Merchant-editable confirmation page |
| G13 | Loyalty and store credit | Points and store credit, on web and POS |
| G14 | Funnel analytics | Visits, conversion, delivered share, source reports, A/B tests |

### Track S: the online seller vertical

| ID | Package | Outcome |
|---|---|---|
| S1 | `online_store` vertical | A fifth vertical with its own capabilities, wording, template and onboarding |
| S2 | Theme engine and customizer | Multi-token themes, presets, live preview (#196, #197) |
| S3 | Sections and pages | Home page sections and custom pages |
| S4 | Landing pages | Single-product pages with an inline order form |
| S5 | Custom domains | A merchant's own domain serves their store, with a certificate |
| S6 | Shipping and couriers | Shipping zones, courier connections, waybills, tracking, courier order states, returns |
| S7 | Dropshipping connectors | Import products from, and forward orders to, supplier networks |
| S8 | Product feeds | Catalog feeds for Meta, Google and TikTok |
| S9 | Store import | Bring a catalog in from Shopify, WooCommerce, a spreadsheet, or EasyOrders |
| S10 | Countries and currencies | Selling outside the home country |
| S11 | Blog | Store blog |

### Track E: ecosystem and business model

| ID | Package | Outcome |
|---|---|---|
| E1 | Per-order wallet plan | A prepaid wallet plan alongside subscriptions |
| E2 | Public API and webhooks | API keys with scopes, rate limits, outbound events |
| E3 | Sheets and automation | Orders pushed to Google Sheets; automation tools through webhooks |
| E4 | Merchant mobile app | Dashboard on a phone with order alerts |
| E5 | AI | Product and page generation, catalog import from a photo or file, an assistant, an MCP server |
| E6 | Custom staff roles | Per-section permissions; session management |
| E7 | Referral programme | Merchant-to-merchant referral commission |
| E8 | Onboarding upgrades | Google sign-in, phone code, store profile questions, a fuller setup checklist |
| E9 | Education and changelog | Tutorials, a public feature board, an announcements channel |
| E10 | Developer platform | Third-party themes and apps |

---

## 6. Architecture

### 6.1 Rules every package follows

These are existing ServeOS conventions (`docs/getting-started/codebase-conventions.md`), restated because every new module must keep them.

- **Module shape.** Business logic lives in `src/server/<domain>/` and is exported through `index.ts`. Routes and pages call the module; they hold no logic.
- **Tenant isolation.** Every new tenant table has `tenant_id`, FORCE row-level security, and is read and written through `withTenant()`.
- **Money.** All arithmetic goes through `src/lib/order-totals.ts`; values are stored as `numeric` strings with `money(n)`.
- **Audit.** Every mutating service emits `recordAuditEvent` in the same transaction. The coverage test fails CI otherwise.
- **Entitlements.** Plan limits and features are checked only through `src/server/entitlements`.
- **Providers.** Each external system sits behind an interface, as `BillingProvider`, `EmailProvider` and `FiscalProvider` already do.
- **Vertical switches.** Behaviour that differs by vertical is a capability in `src/server/verticals/registry.ts`, never a check on the vertical's name.

### 6.2 New modules

| Module | Packages | Responsibility |
|---|---|---|
| `src/lib/i18n` | R1 | Storefront message dictionaries and locale resolution |
| `src/server/tracking` | G1, G14 | Pixel settings, server-side event relay, visit and source capture |
| `src/server/promotions` | G3, G10 | Coupons, automatic offers, quantity offers, bundles |
| `src/server/checkout-config` | G4, G8 | Field registry, area lists, payment rules |
| `src/server/missed-orders` | G5 | Capture, list, convert, follow up |
| `src/server/risk` | G6 | Blocklist, limits, phone code, delivery score |
| `src/server/payments/gateway` | O1 | `PaymentGateway` interface and providers |
| `src/server/reviews` | G9 | Reviews and moderation |
| `src/server/themes` | S2 | Theme tokens and presets |
| `src/server/pages` | S3, S4, S11, G12 | Sections, pages, landing pages, blog, thank-you page |
| `src/server/domains` | S5 | Custom domain verification and host resolution |
| `src/server/shipping` | S6 | Zones, shipments, `CourierProvider` interface and providers |
| `src/server/dropshipping` | S7 | `DropshipProvider` interface and providers |
| `src/server/feeds` | S8 | Catalog feed generation |
| `src/server/imports` | S9, G9 | Catalog import jobs |
| `src/server/wallet` | E1 | Prepaid balance, per-order charges, top-ups |
| `src/server/public-api` | E2 | API keys, scopes, rate limiting |
| `src/server/webhooks` | E2, E3 | Outbound events and delivery log |
| `src/server/loyalty` | G13 | Points and store credit |
| `src/server/ai` | E5 | Generation and assistant |

Existing modules that change most: `ordering` (statuses, order source data, editing), `catalog` (images, slugs, archive), `whatsapp` (connect flow, cross-channel messages), `subscription` and `billing` (enforcement, wallet plan), `notifications` (new event types, a faster worker), `rbac` (custom roles), `verticals` (the fifth vertical and new capabilities).

### 6.3 The fifth vertical

`online_store` is added to `src/server/verticals/registry.ts` with:

- **Capabilities on:** `variants`, `stockTracking`, `inventory`, plus new capabilities `shipping`, `landingPages`, `orderProtection`.
- **Capabilities off:** `modifiers`, `serviceCharge`, `recipes`, `prescriptionUpload`, `dimensionalProducts`, `tradeAccounts`.
- **Fulfilment:** shipping to an address through a zone, in place of pickup and branch delivery areas. A seller has one implicit branch.
- **Storefront template:** `store`, built on the theme engine (S2).

New capabilities are also switched on for existing verticals where they apply: `shipping` for retail and pharmacy, `orderProtection` for all.

### 6.4 Order model changes

- **Statuses.** Courier states are added for shipped orders: `awaiting_pickup`, `in_delivery`, `delivered`, `returning`, `returned`. The state machine in `src/server/ordering/state-machine.ts` gains a shipping path that only orders with a shipment can enter; restaurant and pickup orders keep today's path.
- **Source data.** Each order stores campaign parameters, referrer, landing page and a visitor id (G1).
- **Missed orders** are a separate table, not an order status, so they never enter stock, fiscal or reporting flows until converted.

### 6.5 Delivery score and privacy

The delivery score (G6) is the one feature that shares data across tenants.

- A phone number is stored only as a salted hash in a platform-level table with no tenant column.
- Each tenant contributes outcomes (delivered, refused, cancelled) and sees only an aggregate band and a count, never another tenant's orders.
- A tenant must opt in to contribute and to read.
- Storefront privacy text states that delivery history is used to prevent failed deliveries.
- This needs a legal review against Egypt's Personal Data Protection Law before it is built. Until then G6 ships its single-tenant parts only.

---

## 7. Decisions for the owner

Each has a default that the plan assumes. Changing one changes only the packages named.

| # | Decision | Default | Affects |
|---|---|---|---|
| T1 | ZATCA deadline against the transformation | **Decided 2026-12-06: ZATCA is in scope.** O4 runs beside the repair track, ahead of new features, against the PRD's 2027-02-01 deadline | O4, all tracks |
| T2 | Payment gateway | Unpark Spec 6 now with the merchant's own Paymob credentials. The earlier blocker was the missing commercial registration; the owner reports this is now in place | O1, O2, G8 |
| T3 | Pricing for online sellers | Offer the per-order wallet plan to the `online_store` vertical only; operations verticals stay on subscriptions | E1, R6 |
| T4 | Cross-tenant delivery score | Build after legal review, opt-in | G6 |
| T5 | Exclusions in section 2.2 | Confirmed as excluded | G10 |
| T6 | Merchant mobile app | Web push on the installable dashboard first; a store-listed app after | R2, E4 |
| T7 | First couriers | Bosta and J&T | S6 |
| T8 | SMS | None; WhatsApp and email only | G11, R7 |
| T9 | Theme scope | Presets and a customizer before a free-form section editor | S2, S3 |
| T10 | Who the online seller is | Egyptian cash-on-delivery sellers with their own products; dropshipping support comes last | S1, S7 |

---

## 8. Risks

| Risk | Consequence | Mitigation |
|---|---|---|
| The programme is far larger than recent output | Main received no commits between 2026-09-03 and 2026-11-11 | Ship in the plan's phase order; each phase is useful on its own |
| Two customer types in one product | Marketing and onboarding blur | The vertical picker already separates them; S1 adds a distinct onboarding path |
| EasyOrders' lead with online sellers | Four years of courier links and order history | Enter through sellers who also need POS, inventory or tax compliance; S9 lowers the cost of switching |
| Courier and gateway integrations multiply support load | Each provider breaks in its own way | One provider interface each; two couriers and one gateway before any more |
| Fiscal coupling | Coupons, deposits and returns change the documents ETA receives | Each of G3, G8 and S6 names its fiscal impact in its own spec and is tested against `src/server/fiscal` |
| Shared delivery-score data | Regulatory exposure | Section 6.5; legal review first |

---

## 9. Out of scope

- Fulfilment and warehousing services (EasyOrders' Easy Takhzeen).
- A standalone ERP product (their Daqiq ERP). ServeOS inventory and purchasing already cover this ground.
- A job marketplace for media buyers.
- Markets other than Egypt and Saudi Arabia, except selling abroad from an Egyptian store (S10).
