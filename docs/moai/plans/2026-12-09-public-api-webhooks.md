# Plan: public API v1 and webhooks (E2, issue #262)

Spec: `docs/moai/specs/2026-12-09-public-api-webhooks-design.md`. Branch
`feat/262-public-api-webhooks` off `origin/main`. Test-first; one commit per
item; push after each item whose tests pass. Order is risk order: if time runs
out, authentication and scopes land first.

## Item 1 — spec and plan (this commit)

## Item 2 — `src/server/public-api` core
1. Migration (`npm run db:generate`): `api_keys`, `api_rate_limit_windows`
   (control plane, no RLS, like `pos_devices`); `api_idempotency_keys` (tenant
   RLS block hand-appended per `drizzle/0019_*.sql`); enum value `api_key` on
   `audit_actor_type`.
2. `keys.ts`: `generateApiKey`, `createApiKey`, `listApiKeys`, `revokeApiKey`,
   `rotateApiKey`, `resolveApiKey` (prefix lookup + `timingSafeEqual`),
   `touchLastUsed` (≤ once a minute). Tests: secret shown once and only hash
   stored; wrong secret / revoked / other format → null; cross-tenant revoke
   refused; audit events with no secret in metadata; 10-key cap.
3. `rate-limit.ts`: `consumeRateLimit(keyId, limit, now)`. Tests: counts,
   refuses at limit+1, new window resets, independent per key.
4. `idempotency.ts`: begin / complete / release. Tests: replay, reuse with
   different body, in-progress, abandoned retake, tenant isolation (RLS).
5. `errors.ts` + `http.ts`: `PublicApiError(code,status,message,details)`,
   `errorResponse`, domain error mapping. `handler.ts`: `publicApiRoute({ scope,
   write? }, fn)` — request id, key resolution, tenant status gate, rate limit,
   scope, idempotency, JSON parsing, error mapping, `ctx.withTenant`, audit
   actor. Tests drive it with real `Request`s.
6. `integrations:manage` permission (owner only); `AUDITED_SERVICE_FILES` +
   coverage test; RLS isolation test for `api_idempotency_keys`.

## Item 3 — endpoints
`src/server/public-api/{serializers,cursor,catalog,orders,customers,delivery-areas}.ts`
and thin route files under `src/app/api/public/v1/`. Service changes:
`AuditActorInput.apiKeyId` into catalog audit metadata; `transitionStatus`
accepts `userId: string | null` and `audit.actorType`/`apiKeyId`. Tests per
endpoint: scope refusal, tenant isolation (another tenant's id → 404), cursor
pagination, filters, validation (strict body, foreign category), quota,
state-machine refusal, audit actor `api_key`, PII-view events.

## Item 4 — `src/server/webhooks`
1. Migration: `webhook_endpoints`, `webhook_events`, `webhook_deliveries`,
   `webhook_delivery_attempts` (all tenant RLS).
2. `url-guard.ts` (`net.BlockList` of private ranges; literal + DNS check),
   `secret.ts` (AES-256-GCM), `signature.ts` (sign/verify), `transport.ts`
   (`https.request`, pinned guarded lookup, 10 s timeout, no redirects, body
   discarded), `endpoints.ts` (CRUD, enable, test, retry; audited),
   `enqueue.ts` (outbox in caller's tx), `worker.ts` (claim/deliver/backoff/
   dead/auto-disable + owner notification; housekeeping of rate windows and
   idempotency rows).
3. Hooks: `placeOrder` (order.created), `transitionStatus`
   (order.status_changed), `markPaid` / `confirmOrderPayment` (order.paid),
   `createProduct` / `updateProduct` (product.created / product.updated).
4. `/api/webhooks/worker` (CRON_SECRET) + `.github/workflows/webhook-worker.yml`
   every 5 minutes; `after()` kick from public API writes.
5. Tests: SSRF table (v4/v6/mapped/NAT64, DNS answers), signature round trip,
   outbox atomic with rollback, no rows for tenants without endpoints,
   backoff schedule, dead after 8, auto-disable at 15 + notification, retry,
   test event, RLS isolation.

## Item 5 — dashboard
`/dashboard/settings/api-keys` and `/dashboard/settings/webhooks[/id]`, owner
only, secret shown once, scopes, last used, deliveries with Retry.

## Item 6 — documentation and done-when
`docs/api/public-v1.md` (auth, scopes, every endpoint with examples, errors,
rate limits, idempotency, webhook verification sample in Node). Catalogue row
in `docs/api/README.md`. End-to-end test: a key creates a product through the
route handler, an order is placed, the worker delivers `order.created` to a
real HTTP receiver that verifies the signature with the documented sample.

## Verification at the end
`npx tsc --noEmit`, `npx eslint` on touched paths, `npm run db:check:test`,
full `npm run test`.
