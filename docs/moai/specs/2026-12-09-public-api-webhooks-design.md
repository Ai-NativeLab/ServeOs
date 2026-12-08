# Public API v1 and outbound webhooks (E2, issue #262)

Status: decided, 2026-12-09. Plan: `docs/moai/plans/2026-12-09-public-api-webhooks.md`.

ServeOS gets a versioned, key-authenticated HTTP API for integrators (ERPs,
accounting, marketplaces, custom storefront tooling) and signed outbound
webhooks for order and product events. Done when an outside script holding a
key creates a product and receives a signed `order.created` webhook that it
verifies.

Nothing changes for a tenant that has no API key and no webhook endpoint: the
only new work on existing paths is one indexed `SELECT` inside the order and
product transactions to see whether any endpoint is subscribed.

## 1. Decided defaults

| Topic | Decision |
| --- | --- |
| Base URL | `https://<app host>/api/public/v1/...` — the key, not the host, names the tenant. Any host works; the app host is the documented one. |
| Versioning | Path segment. Additive changes (new fields, endpoints, event types, error codes) ship in v1. Removing or renaming a field, or changing a type or a status code, is a v2. |
| Format | JSON in, JSON out, `snake_case` field names, money as decimal strings (`"125.50"`), timestamps as ISO-8601 UTC. |
| Auth | `Authorization: Bearer sos_<prefix>_<secret>`. One tenant per key. |
| Pagination | Cursor (keyset). `?limit=` default 50, max 100. Response `{ "data": [...], "next_cursor": "..." | null }`. |
| Errors | `{ "error": { "code", "message", "request_id", "details"? } }`, codes in §5. |
| Rate limit | 120 requests per key per fixed 60-second window (`PUBLIC_API_RATE_LIMIT_PER_MINUTE` overrides). `RateLimit-*` headers on every response; 429 with `Retry-After`. |
| Idempotency | Optional `Idempotency-Key` header on every write; 24-hour retention, scoped to the key. |
| Webhook signature | `ServeOS-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>` with `ServeOS-Timestamp`. |
| Delivery | Transactional outbox, worker drain every 5 minutes (GitHub Actions schedule, like `fiscal-worker.yml`) plus an immediate post-response kick, exponential backoff, 8 attempts. |

## 2. API keys

**Format.** `sos_<prefix>_<secret>`: `prefix` is 12 lowercase base32 characters
(random, stored in plain text, unique, shown in the dashboard so an owner can
tell keys apart and find one in a log), `secret` is 32 random bytes in
base64url. The full key is returned exactly once — on create and on rotate —
and never again by any surface.

**Storage.** `api_keys` stores `prefix` and `secret_hash = sha256(full key)`
(hex). A 256-bit random secret does not need a slow hash: there is nothing to
brute-force, and sha256 keeps the per-request cost negligible. Lookup is by
prefix (unique index), then `crypto.timingSafeEqual` on the two digests. A
wrong secret, an unknown prefix, a revoked key and a malformed header all give
the same `401 invalid_api_key` (no oracle for which part was wrong).

**Control-plane table, like `pos_devices`.** The tenant is unknown until the
key is resolved, so `api_keys` (and the per-key rate-limit windows) are not
under RLS; every service query on them filters by `tenant_id` explicitly.
Everything the key then touches goes through `withTenant(key.tenantId)`. A key
can never address another tenant's rows: there is no tenant parameter
anywhere in the API, and RLS backs the explicit filters.

**Lifecycle (owner only, `integrations:manage`, audited).**
- *create* — name (1–60 chars) + scopes (≥ 1). Max 10 active keys per tenant.
- *list* — prefix, name, scopes, created by/at, last used, revoked at. Never a secret or a hash.
- *revoke* — immediate; the next request with it is 401.
- *rotate* — issues a new key with the same name and scopes and revokes the
  old one in the same transaction. Zero-downtime rotation is create a second
  key, deploy it, revoke the first.
- *last used* — stamped by the auth wrapper at most once a minute per key, so
  a busy integration does not turn every read into a write.

Audit actions: `api_key.created`, `api_key.revoked`, `api_key.rotated` (metadata
holds prefix, name and scopes; never the secret or the hash).

A suspended / rejected / onboarding tenant's keys stop working
(`403 tenant_unavailable`), mirroring `requirePosDevice` (#164).

## 3. Scopes

| Scope | Grants |
| --- | --- |
| `products:read` | `GET /products`, `GET /products/{id}`, `GET /categories`, `GET /categories/{id}` |
| `products:write` | `POST /products`, `PATCH /products/{id}`, `POST /categories`, `PATCH /categories/{id}` |
| `orders:read` | `GET /orders`, `GET /orders/{id}` |
| `orders:write` | `POST /orders/{id}/status` only — status changes through the existing state machine. No order creation, no edits, no payment changes. |
| `customers:read` | `GET /customers`, `GET /customers/{id}` |
| `delivery_areas:read` | `GET /delivery-areas` |

A write scope does not imply its read scope; a key asks for both. Every
endpoint declares its one scope in the route file and the wrapper refuses
before the handler runs (`403 insufficient_scope`, `details.required`).

## 4. Endpoints

All under `/api/public/v1`.

| Method | Path | Scope | Notes |
| --- | --- | --- | --- |
| GET | `/products` | products:read | `category_id`, `updated_since` not offered (no `updated_at` column); ordered newest first by `(created_at, id)` |
| GET | `/products/{id}` | products:read | includes `modifier_groups` |
| POST | `/products` | products:write | `createProduct` service: plan quota (`quota_exceeded`), audit, catalog version bump, `product.created` webhook |
| PATCH | `/products/{id}` | products:write | `updateProduct` service: price-change audit event, `product.updated` webhook |
| GET | `/categories` / `/categories/{id}` | products:read | |
| POST | `/categories`, PATCH `/categories/{id}` | products:write | `createCategory` / `updateCategory` |
| GET | `/orders` | orders:read | filters `status`, `branch_id`, `channel`, `payment_status`, `placed_after`, `placed_before`; newest first by `(placed_at, id)` |
| GET | `/orders/{id}` | orders:read | with `items` and `status_history` |
| POST | `/orders/{id}/status` | orders:write | `{ "status", "reason"? }` → `transitionStatus` (state machine, Rx gate, payment-verification gate, restock on cancel, WhatsApp status message, realtime publish, `order.status_changed` webhook) |
| GET | `/customers` / `/customers/{id}` | customers:read | storefront accounts; never `password_hash` |
| GET | `/delivery-areas` | delivery_areas:read | all branches; `branch_id` filter |

**Validation.** Request bodies are parsed by strict zod schemas (unknown keys
refused, so a typo is a 422, not a silent no-op). A `category_id` is checked to
exist *inside the tenant* before the insert — the FK alone would accept another
tenant's category id because referential checks bypass RLS.

**Sensitive reads.** Customer and order payloads carry personal data (name,
phone, email, address). Every customers and orders read records a
`customer.pii_viewed` audit event with the key as actor: one per request, with
the entity ids and field names, never the values (same rule as
`recordCustomerPiiView`).

## 5. Errors

```json
{ "error": { "code": "insufficient_scope", "message": "This key lacks the orders:write scope.", "request_id": "req_…", "details": { "required": "orders:write" } } }
```

| HTTP | code | When |
| --- | --- | --- |
| 400 | `invalid_json` | Body is not JSON |
| 400 | `invalid_cursor` | Cursor not issued by this API |
| 400 | `invalid_parameter` | Query parameter malformed (`details.issues`) |
| 401 | `invalid_api_key` | Missing, malformed, unknown or revoked key |
| 403 | `insufficient_scope` | Key lacks the endpoint's scope |
| 403 | `tenant_unavailable` | Tenant suspended / not yet live |
| 403 | `quota_exceeded` | Plan limit reached (products) |
| 404 | `not_found` | No such resource *in this tenant* |
| 409 | `invalid_transition` | State machine refuses the status change |
| 409 | `payment_not_verified` | Offline payment pending verification blocks a release status |
| 409 | `idempotency_in_progress` | A request with this key is still running |
| 422 | `validation_failed` | Body fails the schema (`details.issues`) |
| 422 | `idempotency_key_reused` | Same `Idempotency-Key`, different request |
| 429 | `rate_limited` | Window exhausted (`Retry-After`) |
| 500 | `internal_error` | Anything else; message is generic, `request_id` is in the server log |

Every response carries `X-Request-Id`. No error ever echoes the key, a hash, a
webhook secret or a stack.

## 6. Rate limiting

Fixed 60-second windows in Postgres: `api_rate_limit_windows (api_key_id,
window_start, request_count)`, one atomic `INSERT … ON CONFLICT DO UPDATE SET
request_count = request_count + 1 RETURNING request_count` per request. Same
discipline as the enquiries IP ledger (a counted Postgres ledger, no Redis),
but a counter row instead of counting event rows, because API volume is
orders of magnitude higher. Rows older than one hour are deleted by the webhook
worker tick. The window is counted right after the key resolves and before
the scope check, so every authenticated request counts, refused or not. Unknown keys are not
counted (there is no row to count against) — brute force on keys is
infeasible at 256 bits.

## 7. Idempotency

`Idempotency-Key` (1–255 printable chars) on POST/PATCH. Table
`api_idempotency_keys` (tenant RLS): `(api_key_id, key)` unique, request
fingerprint = sha256 of method + path + body, stored response status + body.

- first use: row inserted as in-progress, handler runs, response stored;
- replay with the same fingerprint: stored response returned with
  `Idempotent-Replayed: true`, handler not run;
- same key, different fingerprint: `422 idempotency_key_reused`;
- still in progress: `409 idempotency_in_progress` (an in-progress row older
  than 5 minutes is treated as abandoned and retaken);
- a 5xx or a 429 is not stored (the row is released) so the client can retry.

Rows expire after 24 hours (deleted by the worker tick). The domain write and
the idempotency record are separate transactions (the services own their
transactions); the narrow crash window between them is documented, and the
5-minute abandonment rule bounds it.

## 8. Audit

New actor type `api_key` (enum value added to `audit_actor_type`). Every write
made through the API runs the existing service with
`{ actorUserId: null, actorType: "api_key", apiKeyId, fingerprint(ip, ua) }`;
the services put `apiKeyId` into the event metadata, which is inside the hash
chain. `transitionStatus` takes a nullable user id and an optional actor type
for this; existing callers are unchanged.

## 9. Webhooks

**Events (v1).** `order.created` (every channel that goes through
`placeOrder`, storefront, WhatsApp and POS alike), `order.status_changed`
(`transitionStatus`), `order.paid` (`markPaid`, `confirmOrderPayment`),
`product.created`, `product.updated`, plus `webhook.test` from the dashboard.

**Payload.**
```json
{ "id": "evt_…", "type": "order.created", "created_at": "2026-12-09T10:00:00.000Z", "api_version": "v1", "data": { "order": { … same shape as GET /orders/{id} … } } }
```

**Endpoints** (`webhook_endpoints`, tenant RLS, owner only, audited): URL,
description, subscribed event types (≥ 1), status `active | disabled`,
`disabled_reason`, `consecutive_failures`. Max 10 per tenant. The signing
secret `whsec_<base64url 32 bytes>` is shown once at creation and stored
encrypted (AES-256-GCM, key from `WEBHOOK_SECRET_KEY`; a fixed development key
outside production, refusal to create endpoints in production without it).

**URL policy (SSRF).** `https:` only; no userinfo; no IP-literal or hostname
that is, or resolves to, a loopback, private (RFC 1918, ULA), link-local,
CGNAT, multicast, unspecified, documentation, benchmark or reserved address
(IPv4 and IPv6, IPv4-mapped and NAT64 forms unwrapped). Checked at
registration (literal + DNS) and again at every delivery: the delivery's
socket connects only to an address the guard approved in the same lookup (the
custom `lookup` passed to `https.request`), so DNS rebinding between check and
connect cannot reach an internal address.

**Outbox.** `enqueueWebhookEvent(tx, …)` runs inside the domain transaction: if
any active endpoint subscribes to the type it inserts one `webhook_events` row
and one `webhook_deliveries` row per endpoint; otherwise it writes nothing. A
rolled-back order never produces an event; a committed one always has its
deliveries.

**Delivery.** `drainWebhookDeliveries(transport)` iterates tenants, claims due
rows with `FOR UPDATE SKIP LOCKED` (stall reclaim after 5 minutes, like the
email outbox), POSTs, and logs every attempt in `webhook_delivery_attempts`
(status code, error class, duration). 2xx = delivered. Anything else, a
timeout (10 s) or a connection error = failed attempt; a 3xx is a failure (no
redirects followed). Backoff `min(30 s × 2^attempt, 1 h)`; after 8 attempts the
delivery is `dead`. The response body is never stored.

**Auto-disable.** 15 consecutive failed attempts on one endpoint (across
deliveries; any success resets) disables it, records
`webhook.endpoint.auto_disabled`, and sends the owners an in-app notification.
Pending deliveries for a disabled endpoint wait; re-enabling resumes them.

**Manual.** "Send test event" (delivers `webhook.test` now and shows the result)
and "Retry" on a failed or dead delivery (re-queues with a fresh attempt
budget and delivers now). Both audited.

**Headers sent.** `Content-Type: application/json`, `User-Agent:
ServeOS-Webhooks/1`, `ServeOS-Event-Id`, `ServeOS-Event-Type`,
`ServeOS-Timestamp` (unix seconds), `ServeOS-Signature: v1=<hex>`. Receivers
must reject timestamps more than 5 minutes old and compare signatures in
constant time; delivery is at-least-once, so receivers de-duplicate on
`ServeOS-Event-Id`.

## 10. Dashboard

Settings tabs *API keys* and *Webhooks*, gated by the new owner-only
permission `integrations:manage` (precedent: `fiscal:manage`). The key's
secret and the endpoint's signing secret are shown once in a copy box after
creation. Webhook endpoint page lists recent deliveries with status, attempts,
last response code and Retry.

## 11. Environment variables

| Variable | Required | Default |
| --- | --- | --- |
| `WEBHOOK_SECRET_KEY` | production, to create endpoints | dev-only fixed key elsewhere |
| `PUBLIC_API_RATE_LIMIT_PER_MINUTE` | no | 120 |
| `CRON_SECRET` | already exists; also gates `/api/webhooks/worker` | — |

## 12. Out of scope (v1)

- Creating orders, editing order contents, refunds, payment changes over the API.
- Deleting products or categories; variants, modifiers, stock and branch availability writes.
- Inventory, purchasing, POS, fiscal and staff endpoints.
- OAuth / third-party app marketplace; per-branch keys; key expiry dates.
- Webhook secret rotation (delete and recreate the endpoint), per-endpoint
  custom headers, event replay beyond Retry, `customer.*` events.
- POS sales emit `order.created` only because they go through `placeOrder`;
  no POS route, response or offline behaviour changes.
- `updated_since` filters (no `updated_at` on products/customers today).
- An OpenAPI document (the Markdown reference is the contract for v1).

## 13. Security review fixes (2026-12-08)

These supersede the matching statements above where they differ.

- **Drain fairness.** Round-robin across tenants (shuffled, one delivery per
  turn), 30 s per-tenant budget and a 240 s deadline per worker run, checked
  before every send so a full 10 s timeout still fits; a tenant whose turn
  throws is dropped for that run only. Claims are one row at a time. The
  post-response kick drains only the writing tenant (5 deliveries / 15 s /
  25 s) and now also follows POS sales, tenders, refunds and status changes,
  dashboard status changes, mark-paid, payment confirm/reject and customer
  self-cancel. An endpoint whose last 20 deliveries were mostly over 5 s is
  throttled to one delivery a minute (`slow_since`, `throttled_until`),
  audited `webhook.endpoint.throttled`, owners warned once per spell. A
  delivery whose endpoint was deleted mid-send settles without an attempt row.
- **Personal data.** Order events always carry customer id, notes and payment
  reference; name, phone, email and delivery address only for an endpoint with
  `include_customer_contact` (default off, null otherwise, stripped per
  endpoint at send time). Creating an order-event endpoint requires the owner's
  acknowledgement. Each delivery batch that sent personal data records one
  `webhook.personal_data_disclosed` event. `webhook_events.payload` is emptied
  after 30 days (`payload_purged_at`); a purged event is never sent or retried.
  Delivery attempts hold no bodies.
- **API personal-data reads** are queued in `api_pii_reads` (tenant RLS) on the
  request path, with no audit-chain lock, and folded into the chain by the
  worker, still one `customer.pii_viewed` per request. Idempotency records keep
  the response's personal-data view and a replay records it again; records older
  than 24 h are never replayed, swept or not. The idempotency response is stored
  on the write's own transaction (services take an `inTx` hook), so a failure
  after commit cannot free the key.
- **Events.** `order.created` is queued after `placeOrder`'s `onPlaced`, so a
  POS sale's payload has its settled payment status; `order.paid` on a fully
  paid POS sale or a settling tender; `order.status_changed` on customer
  self-cancel; new additive `order.refunded` (a refund moves `payment_status`,
  not `status`); order payloads include `status_history`.
- **SSRF.** `::ffff:0:0/96` (IPv4-translated) blocked outright; ports 443 and
  8443 only (registration and delivery); dedicated https agent with no proxy
  settings; connection failures stored as `connection_error` without the socket
  code, shown as "could not connect".
- **Limits.** Per tenant (default 2 × the per-key limit) as well as per key;
  30 failed well-formed keys per address per minute; 64 KB request body cap
  (`413 payload_too_large`); product quota re-counted under a per-tenant lock
  in the insert transaction.
