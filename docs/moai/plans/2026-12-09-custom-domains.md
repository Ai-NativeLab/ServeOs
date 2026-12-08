# Custom Domains — Implementation Plan

**Spec:** [`docs/moai/specs/2026-12-09-custom-domains-design.md`](../specs/2026-12-09-custom-domains-design.md) · **Issue:** #234
**Branch:** `feat/234-custom-domains` (stacked on `feat/260-customer-accounts`)

Test-first throughout; one commit per item; push after each item whose tests pass.

## 1. Spec and plan
- This file and the spec. Commit `docs: custom domains design and plan (#234)`.

## 2. `src/server/domains` — add, records, verify, status, remove
1. `hostname.ts` — `normalizeHostname(input, root)` → `{ ok, hostname } | { ok:false, reason }`:
   strips scheme/path/trailing dot, lowercases, IDN → punycode; rejects IPs, ports,
   wildcards, single labels, bad labels, numeric TLDs, the platform's own root and its
   parent, `serveos.tech`/`serveos.com`, `localhost`, `vercel.app`. `companionOf(name, apex)`.
   Unit tests first.
2. `provider.ts` — `DomainProvider` interface + `ProviderDomain`, `ProviderConfig` types.
   `fake-provider.ts` — in-memory, test controls (`setOwnershipVerified`, `setDnsConfigured`,
   `failNext`). `vercel-provider.ts` — `VercelDomainProvider(transport, { projectId, teamId })`
   mapping the four endpoints; `fetchTransport(token)`. Tests drive Vercel through a recorded
   fake transport (paths, methods, bodies, 409/400 mapping). No network.
3. `schema.ts` — `custom_domains` table; `tenants.custom_domain_alias`, `custom_domain_live`.
   `npm run db:generate`, hand-append ENABLE/FORCE RLS + policy, `db:migrate:test`,
   `db:check:test`. RLS isolation test.
4. `records.ts` — DNS records to show from challenge + config (TXT, A for apex, CNAME otherwise).
5. `service.ts` — `addCustomDomain`, `refreshCustomDomain`, `removeCustomDomain`,
   `getCustomDomain`; audit on each; `requireFeature("custom_domain")`; global uniqueness
   → `DomainTakenError`; routing projection onto `tenants`. Add to `AUDITED_SERVICE_FILES`.
6. `errors.ts` (DomainError with en/ar), `index.ts` barrel, `activeDomainProvider()`.

## 3. Host resolution
1. `host-lookup.ts` — `lookupCustomDomainHost(host)` against `tenants` (control table),
   cached 60 s, bounded; `clearCustomDomainHostCache()`.
2. `middleware-routing.ts` — `isCustomDomainCandidate(host, root)`;
   `customDomainPathAllowed(pathname)`.
3. `proxy.ts` — for a candidate host: race the lookup against 300 ms; hit → storefront
   (slug header, locale as today) or 308 to primary; miss → unchanged; timeout/error → 503.
   Non-allowlisted path on a custom host → 404. Tests: proxy unit tests with the lookup
   mocked, plus a DB-backed end-to-end test (fake provider → certificate_issued → request with
   that Host serves the store; alias 308s; `/dashboard` 404s; another tenant's/unverified host never resolves).

## 4. `storePrimaryUrl`
- Pure helper + tests; storefront metadata canonical + `og:url`; adopt in customer
  password-reset/email-verification links, WhatsApp runner links, dashboard share/QR.
  Cookie-scope guard test.

## 5. Dashboard: Settings → Domain
- Tab (permission `tenant:manage`), page, server actions (`addDomainAction`,
  `refreshDomainAction`, `removeDomainAction`) re-checking permission; records table with copy
  buttons; status badge; 30 s poll while pending/verified; upsell when the plan lacks the
  feature; notice when no provider is configured. Action tests.

## 6. Scheduled check
- `checkAllCustomDomains(provider)` — plan-loss disable, refresh, alert owners once per
  misconfiguration episode. Wired into `/api/notifications/worker` (guarded). Tests with the fake.

## Finish
- `npx tsc --noEmit`, `npx eslint <touched>`, full `npm run test`, `npx next build`; push.
