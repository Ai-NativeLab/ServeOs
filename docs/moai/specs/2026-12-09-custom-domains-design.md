# Custom Domains for Storefronts — Design

**Date:** 2026-12-09 · **Issue:** #234 (S5, part of #214) · **Status:** decided defaults, implemented on `feat/234-custom-domains`
**Plan:** [`docs/moai/plans/2026-12-09-custom-domains.md`](../plans/2026-12-09-custom-domains.md)

## Why

Stores are served at `{slug}.<root>`. A merchant on a plan with the
`custom_domain` feature wants the same storefront at their own address
(`www.mystore.com`) over HTTPS. `tenants.custom_domain` and the plan feature
already exist; nothing reads them.

## Decisions (defaults, not options)

### D1. One custom domain per store, entered by the owner as typed

The owner enters one hostname; that is the **primary** host. We never
silently swap it for another form.

- If the primary is the **apex** (`mystore.com`), we also add `www.mystore.com`
  as a **redirect host** (308 → apex).
- If the primary is **`www.<apex>`**, we also add the apex as a redirect host
  (308 → `www`).
- Any other subdomain (`shop.mystore.com`) is a single host; no companion.

Apex detection uses the provider's answer (`apexName` in Vercel's add-domain
response), not our own suffix list, because `mystore.com.eg` is an apex with
three labels. The UI **recommends `www.`** and says why, following Vercel's
guidance that `www` with a CNAME gives the CDN more control than an apex A
record ([deploying-and-redirecting][vd-redirect]). Both hosts are added to the
Vercel project; the redirect host is registered with `redirect` +
`redirectStatusCode: 308` ([add-domain][va-add]) and the proxy also issues the
308 itself, so the redirect holds even if the request reaches the app.

### D2. The `{slug}.<root>` address keeps serving; the custom domain is canonical

The old address is **not redirected**. Both serve the same store; when the
custom domain is healthy, every page declares it as canonical
(`<link rel="canonical">`, `og:url`), and every absolute link this branch
builds points at it.

Why not redirect: the only scheduled re-check that Vercel Hobby allows is
once a day (pitfall 1 in `docs/references/environments.md`). A redirect from
the slug address to a custom domain whose DNS broke this morning would send
every shopper with an old link, QR code or WhatsApp message to a dead site for
up to a day. Canonical gets the SEO and link consolidation without that
failure mode. Revisit (redirect mode) once checks can run more often.

### D3. Sessions, cookies, cart and locale on a different site

Every cookie in the app is **host-only** (no `Domain` attribute) — verified by
reading every `cookies.set` call, and pinned by a guard test
(`src/server/domains/cookie-scope.test.ts`) that fails if any `cookies.set`
gains a `domain` option. Consequences, all intended:

| Thing | On the custom domain |
|---|---|
| Platform session (`serveos_session`, set on `app.`/`admin.<root>`) | Never sent to, and unreadable by, the custom domain (different site). |
| Customer session (`serveos_customer`) | Its own session. A shopper signed in on `{slug}.<root>` signs in again on the custom domain; the account is the same (accounts are per tenant, not per host). |
| Cart (`localStorage`) | Per origin: a cart started on the slug address does not follow to the custom domain. Accepted; canonical links steer new visits to one host. |
| Locale (`serveos-locale`) | Same mechanism as today: cookie per host, else the store's `defaultLocale` resolved by the proxy (the custom host is mapped to the slug first). |

### D4. Only the storefront ever serves on a custom domain

On a custom host the proxy forces `x-surface: storefront` and the resolved
`x-tenant-slug`, strips any client-sent copy, and serves only an
**allowlist** of storefront paths: `/`, `/checkout`, `/order/*`,
`/account`, `/account/*`, the storefront APIs (`/api/orders*`,
`/api/payment-proof`, `/api/prescriptions`, `/api/delivery-areas`,
`/api/menu`, `/api/health`), the PWA files and static assets. Everything else
(`/dashboard`, `/admin`, `/login`, `/register`, `/subscribe`, `/en`, every
other API) answers **404**. So a merchant domain can never host a platform
login form or receive a staff session cookie.

### D5. Host resolution in the proxy

- Hosts under the root, the root itself, `localhost`/`*.localhost`, IP
  literals, single-label hosts and `*.vercel.app` keep today's routing
  exactly (no database read).
- Any other host is looked up against `tenants.custom_domain` /
  `tenants.custom_domain_alias` — a control table, populated **only** with
  hosts that have been live (ownership verified by the provider AND DNS
  pointing at it). An unverified, pending, disabled or removed host is never
  in those columns, so it can never resolve.
- Why "has been live" and not just "ownership verified": Vercel asks for the
  TXT challenge only when a domain is already in use on another Vercel
  account ([add a domain][vd-add]), so `verified: true` alone does not prove
  the store controls the domain's DNS. DNS pointing at the project does.
  (A dangling DNS record pointing at Vercel remains the domain owner's risk;
  see Out of scope.)
- The lookup is cached per process (60 s, bounded) and races a 300 ms timer,
  like the locale lookup. A slow or failing database yields **503 with
  `Retry-After`** for that request — never marketing, never another store —
  and the miss is not cached.
- A host that is not a custom domain keeps today's behaviour (marketing).
- A redirect host 308s to `https://<primary><path>`; the target is built from
  the database value, never from request input, so it is not an open redirect.

### D6. Data model

- `custom_domains` (tenant data, **FORCE RLS**, through `withTenant()`): one
  row per hostname, `role` `primary | redirect`, `status`, the provider's
  ownership challenge, the DNS records to show, timestamps
  (`verified_at`, `live_at`, `misconfigured_since`, `last_checked_at`,
  `alerted_at`), `last_error`. `hostname` is **globally unique** — a unique
  index applies across tenants even under RLS — so a host cannot belong to
  two stores; a collision returns "already connected to another store"
  without naming it. One primary per tenant (partial unique index).
- `tenants` (control table, read by the proxy): `custom_domain` (existing,
  unique), new `custom_domain_alias` (unique) and `custom_domain_live`
  (boolean). These are the routing projection of `custom_domains` and are only
  written by `src/server/domains`.

### D7. Status model

| Status | Meaning | Routes? | Canonical? |
|---|---|---|---|
| `pending` | Added; ownership not verified (TXT challenge outstanding) or not yet checked. | no | no |
| `verified` | Provider verified ownership; DNS not yet pointing at Vercel. | no | no |
| `certificate_issued` | Verified and Vercel's config check reports `misconfigured: false`. | yes | **yes** |
| `misconfigured` | Was `certificate_issued`; the check now fails. | yes | no |
| `disabled` | The plan no longer includes `custom_domain`. | no | no |

"Certificate issued" is derived from Vercel's config endpoint, whose
`misconfigured` field is documented as "Whether or not the domain is
configured AND we can automatically generate a TLS certificate"
([domain config][va-config]); Vercel issues Let's Encrypt certificates
automatically over HTTP-01 once DNS points at it ([SSL][vd-ssl]). We do not
read certificate objects directly (see UNVERIFIED).

### D8. Removal and plan loss

- **Removal** (owner): removes both hosts from the provider, deletes the rows,
  clears the tenant columns, audits. The slug address becomes canonical again
  at once; other server instances stop routing within the 60 s cache.
- **Plan loss**: the daily sweep finds the store no longer has
  `custom_domain` → status `disabled`, routing cleared, owner notified, rows
  and provider registration **kept** so an upgrade and a re-check restore it
  without new DNS work. Adding or re-checking requires the feature
  (`requireFeature`), so a disabled domain only comes back on a plan that has it.

### D9. The store's primary URL — one helper for every branch

`storePrimaryUrl(tenant, path?)` in `src/server/domains/primary-url.ts` (pure,
re-exported from `@/server/domains`):

```ts
storePrimaryUrl({ slug, customDomain, customDomainLive }, "/order/abc")
// → "https://www.mystore.com/order/abc" when live, else buildTenantUrl(slug, path)
```

On this branch it feeds the storefront canonical/`og:url`, the customer
password-reset and email-verification links, the WhatsApp order links, and the
dashboard's share link + QR code. **Other branches that build absolute store
URLs — emails, product feeds, sitemaps, webhooks, QR codes — should call
`storePrimaryUrl(tenant, path)` instead of `buildTenantUrl(tenant.slug, path)`**
when they merge with this one; it takes the tenant row they already hold.

### D10. Provider boundary

`DomainProvider` (`add`, `verify`, `config`, `remove`) with
`VercelDomainProvider` over an injected `VercelTransport` (the only code that
would call `api.vercel.com`) and `FakeDomainProvider` for tests and local dev.
`activeDomainProvider()` picks: `DOMAIN_PROVIDER=fake` → fake; Vercel
credentials present → Vercel; otherwise none, and the dashboard says custom
domains are not available on this environment. No token is ever logged or
returned to the client.

Endpoints used ([REST API][va-add]):

| Operation | Endpoint |
|---|---|
| add | `POST /v10/projects/{idOrName}/domains` `{ name, redirect?, redirectStatusCode? }` → `{ name, apexName, verified, verification[] }`; 409 = in use on another project |
| verify | `POST /v9/projects/{idOrName}/domains/{domain}/verify`; 400 codes (`missing_txt_record`, …) mean "not yet" |
| config | `GET /v6/domains/{domain}/config?projectIdOrName=…` → `misconfigured`, `recommendedIPv4[]`, `recommendedCNAME[]` (rank 1 preferred) |
| remove | `DELETE /v9/projects/{idOrName}/domains/{domain}` |

DNS records shown to the owner: the TXT challenge exactly as Vercel returns it
(`_vercel.<apex>`) when ownership is unverified; an **A** record for an apex
and a **CNAME** for a subdomain ([add a domain][vd-add]), with values taken
from the config endpoint's rank‑1 recommendation (Vercel now issues
per-project CNAME targets, so values are never hard-coded).

### D11. Scheduled re-check and alerting

The daily `/api/notifications/worker` tick (the only cron slot Hobby allows)
also runs `checkAllCustomDomains`, guarded so a provider failure never fails
the mail drain. Per store: plan check (D8), then verify + config. A live
domain found `misconfigured` notifies the owners (in-app + email,
`system_alert`, warning) once per episode (`alerted_at`); recovery clears the
episode. Plan loss notifies them once too. While a domain is `pending`,
`verified` or `misconfigured`, the dashboard page re-checks every 30 s while
open and visible (throttled server-side to one provider round per 20 s per
store), and "Check now" does the same on demand.

### D12. Permissions, gating, audit

Owner only: the page and actions require `tenant:manage` (owner-only in
`ROLE_PERMISSIONS`). `add` and `refresh` call `requireFeature(tenantId,
"custom_domain")`. Every mutating function emits an audit event —
`domain.added`, `domain.status_changed`, `domain.removed`, `domain.disabled` —
and `src/server/domains/service.ts` is in `AUDITED_SERVICE_FILES`.

## Environment variables

| Name | Where | Meaning |
|---|---|---|
| `DOMAIN_PROVIDER` | optional | `fake` forces the in-memory provider (dev/test); unset = Vercel when configured |
| `VERCEL_DOMAINS_TOKEN` | Vercel project env (secret) | API token able to manage the project's domains |
| `VERCEL_DOMAINS_PROJECT_ID` | Vercel project env | the `serve-os` / `serve-os-qa` project id |
| `VERCEL_DOMAINS_TEAM_ID` | optional | team scope (`teamId`) if the project moves to a team |

## Out of scope (v1)

- More than one custom domain per store; wildcard custom domains.
- Redirect mode for the slug address (D2), and a host-level redirect for
  routes outside the allowlist.
- Bringing an existing session or cart across hosts.
- Expiring hostname claims that never go live (a store can hold a host it
  cannot prove by keeping it `pending`); release is manual (remove) for now.
- Protection against a dangling DNS record that points at Vercel with no
  project attached (standard subdomain takeover; owner's DNS hygiene).
- Uploading a merchant's own certificate (Enterprise-only on Vercel).
- Buying domains, managing DNS on the merchant's behalf, nameserver delegation.
- Reacting to a plan change instantly (the daily sweep applies it).
- A Playwright run against a real domain; proof is the fake provider plus
  proxy requests carrying the custom `Host`.

## UNVERIFIED

- That Vercel's error body is `{ error: { code, message } }` — the provider
  reads it defensively and falls back to the HTTP status.
- That `misconfigured: false` means a certificate is already **installed**
  (the docs say Vercel *can* generate one; issuance follows asynchronously).
- That a separate certificate endpoint exists for project domains; not used.
- Whether `VERCEL_PROJECT_ID` collides with a Vercel system variable — avoided
  by namespacing ours.
- Hobby limit of 50 custom domains per project ([add a domain][vd-add]) is
  documented; how the API reports hitting it is not.
- Behaviour of `www` auto-redirect on Vercel's side when only one host is added.

[va-add]: https://vercel.com/docs/rest-api/reference/endpoints/projects/add-a-domain-to-a-project
[va-config]: https://vercel.com/docs/rest-api/reference/endpoints/domains/get-a-domain-s-configuration
[vd-add]: https://vercel.com/docs/domains/working-with-domains/add-a-domain
[vd-redirect]: https://vercel.com/docs/domains/working-with-domains/deploying-and-redirecting
[vd-ssl]: https://vercel.com/docs/domains/working-with-ssl

Also read: [verify project domain](https://vercel.com/docs/rest-api/reference/endpoints/projects/verify-project-domain),
[get a project domain](https://vercel.com/docs/rest-api/reference/endpoints/projects/get-a-project-domain),
[remove a domain](https://vercel.com/docs/rest-api/reference/endpoints/projects/remove-a-domain-from-a-project).
