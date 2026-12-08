# ServeOS Public API v1

Programmatic access to one business's catalog, orders, customers and delivery
areas, plus signed webhooks for order and product events. Design record:
[`docs/moai/specs/2026-12-09-public-api-webhooks-design.md`](../moai/specs/2026-12-09-public-api-webhooks-design.md).

- [Basics](#basics) · [Authentication](#authentication) · [Scopes](#scopes) · [Pagination](#pagination)
- [Errors](#errors) · [Rate limits](#rate-limits) · [Idempotency](#idempotency)
- Endpoints: [Products](#products) · [Categories](#categories) · [Orders](#orders) · [Customers](#customers) · [Delivery areas](#delivery-areas)
- [Webhooks](#webhooks) · [Verifying signatures](#verifying-signatures)

## Basics

| | |
| --- | --- |
| Base URL | `https://<your ServeOS app host>/api/public/v1` |
| Format | JSON request and response bodies, UTF-8, `snake_case` fields |
| Money | Decimal strings: `"125.50"` |
| Timestamps | ISO-8601 UTC: `"2026-12-09T10:00:00.000Z"` |
| Ids | UUIDs |
| Versioning | `v1` in the path. New fields, endpoints, event types and error codes can appear in v1 at any time — ignore what you do not recognise. Removing or renaming a field, or changing a type or status code, only happens in a `v2`. |

Every response carries `X-Request-Id`; quote it when you contact support.

## Authentication

The business owner creates keys under **Settings → API keys**. A key looks like

```
sos_k7f2m4q9x3ab_1cA3…(43 characters)
```

`sos_` + a 12-character public **prefix** (shown in the dashboard so you can
tell keys apart) + `_` + the secret. The full key is shown **once**, when it is
created or rotated; ServeOS stores only a hash of it. Send it as a bearer token:

```bash
curl https://app.serveos.example/api/public/v1/products \
  -H "Authorization: Bearer $SERVEOS_API_KEY"
```

- A key belongs to exactly one business. There is no tenant parameter anywhere; the key decides.
- A missing, malformed, unknown or revoked key is always `401 invalid_api_key` (the response does not say which). Past 30 requests a minute from one address with a well-formed key that does not work, that address gets `429 rate_limited` for the rest of the minute (any key).
- If the business is suspended or not yet live, every key answers `403 tenant_unavailable`.
- **Rotate** issues a new key with the same name and scopes and revokes the old one at once. For zero downtime, create a second key, deploy it, then revoke the first.
- At most 10 active keys per business.

Writes made with a key appear in the business's audit log with the key as the
actor. Reads of customer personal data (any orders or customers endpoint, and
`POST /orders/{id}/status`, whose response is an order) are recorded too: one
entry per request naming the records and fields, never the values. They are
written to the audit log by the scheduled worker, so they appear within a few
minutes of the request. An idempotent replay of such a response is recorded
again, marked as a replay.

## Scopes

A key carries one or more scopes chosen at creation. A write scope does **not**
imply its read scope.

| Scope | Grants |
| --- | --- |
| `products:read` | `GET /products`, `GET /products/{id}`, `GET /categories`, `GET /categories/{id}` |
| `products:write` | `POST /products`, `PATCH /products/{id}`, `POST /categories`, `PATCH /categories/{id}` |
| `orders:read` | `GET /orders`, `GET /orders/{id}` |
| `orders:write` | `POST /orders/{id}/status` (status changes only) |
| `customers:read` | `GET /customers`, `GET /customers/{id}` |
| `delivery_areas:read` | `GET /delivery-areas` |

Calling an endpoint without its scope returns `403 insufficient_scope` with
`details.required`.

## Pagination

List endpoints return newest first:

```json
{ "data": [ … ], "next_cursor": "WyIyMDI2LTEyLTA5IDEwOjAwOjAwLjEyMzQ1NiswMCIsIjk…" }
```

Pass `next_cursor` back as `?cursor=` for the next page; `null` means you have
reached the end. `?limit=` is 1–100 (default 50). Cursors are opaque; a cursor
this API did not issue is `400 invalid_cursor`. Keep the other query
parameters the same between pages.

## Errors

Every error has the same shape:

```json
{
  "error": {
    "code": "validation_failed",
    "message": "The request body is invalid.",
    "request_id": "req_6f1c0d9e2b7a4c1f8e3d5a7b9c0e1f2a",
    "details": { "issues": [ { "path": "base_price", "message": "a non-negative amount with at most 2 decimals" } ] }
  }
}
```

| HTTP | `code` | Meaning |
| --- | --- | --- |
| 400 | `invalid_json` | Body is not valid JSON |
| 413 | `payload_too_large` | Body larger than 64 KB |
| 400 | `invalid_parameter` | A query parameter or the `Idempotency-Key` header is malformed (`details.parameter`) |
| 400 | `invalid_cursor` | Cursor not issued by this API |
| 401 | `invalid_api_key` | Missing, malformed, unknown or revoked key |
| 403 | `insufficient_scope` | Key lacks the endpoint's scope (`details.required`) |
| 403 | `tenant_unavailable` | The business is suspended or not live |
| 403 | `quota_exceeded` | The business's plan limit is reached (products) |
| 404 | `not_found` | No such resource in this business (also for ids of other businesses and non-UUID ids) |
| 409 | `invalid_transition` | The order cannot move to that status from its current one |
| 409 | `payment_not_verified` | An offline payment awaits verification; release statuses are blocked |
| 409 | `idempotency_in_progress` | A request with the same `Idempotency-Key` is still running |
| 422 | `validation_failed` | Body fails validation (`details.issues`); unknown fields are refused |
| 422 | `idempotency_key_reused` | Same `Idempotency-Key`, different request |
| 429 | `rate_limited` | Rate limit reached; see `Retry-After` |
| 500 | `internal_error` | Unexpected failure; safe to retry with the same `Idempotency-Key` |

## Rate limits

120 requests per key per minute, and 240 per business across all its keys
(fixed one-minute windows): creating more keys does not raise what one
business can send. Every authenticated response includes the figures of
whichever limit is closer to running out:

| Header | Meaning |
| --- | --- |
| `RateLimit-Limit` | Requests allowed per window |
| `RateLimit-Remaining` | Requests left in this window |
| `RateLimit-Reset` | Seconds until the window resets |

Past the limit you get `429 rate_limited` with `Retry-After` (seconds).
Refused requests count, so back off rather than retrying in a loop.

## Idempotency

Send `Idempotency-Key: <1–255 printable ASCII characters>` on any `POST` or
`PATCH` to make retries safe:

- the first request runs and its response is stored for 24 hours, in the same transaction as the write, so a write that happened always has its stored response;
- a retry with the same key and the **same** method, path and body gets the stored response, with `Idempotent-Replayed: true`, and does nothing again;
- the same key with a different request is `422 idempotency_key_reused`;
- while the first request is still running, a retry gets `409 idempotency_in_progress`;
- `5xx` and `429` responses are not stored, so a retry with the same key runs again (unless the write itself committed: then the retry gets its stored response);
- after 24 hours a key is forgotten: the same key is a new request, whatever it carries.

Keys are scoped to the API key. Use a UUID per logical operation.

---

## Products

### `GET /products` — `products:read`

Query: `limit`, `cursor`, `category_id`.

```bash
curl "https://app.serveos.example/api/public/v1/products?limit=2" -H "Authorization: Bearer $KEY"
```

```json
{
  "data": [
    {
      "id": "3f0c1f5e-8a51-4b8e-9d0b-6a1f2c3d4e5f",
      "category_id": "a2d4f6b8-1c3e-4a5b-8c7d-9e0f1a2b3c4d",
      "name_en": "Margherita", "name_ar": "مارجريتا",
      "description_en": null, "description_ar": null,
      "base_price": "100.00", "image_url": null, "brand": null, "sku": "PZ-1",
      "unit_of_measure": null, "requires_prescription": false,
      "track_stock": false, "stock_quantity": null,
      "is_featured": false, "is_published": true, "sort_order": 0,
      "created_at": "2026-12-09T09:12:44.120Z"
    }
  ],
  "next_cursor": null
}
```

### `GET /products/{id}` — `products:read`

The product plus `modifier_groups`:

```json
{ "data": { "id": "3f0c…", "name_en": "Margherita", "base_price": "100.00", "…": "…",
  "modifier_groups": [ { "id": "…", "name_en": "Size", "name_ar": "الحجم", "required": true,
    "min_selections": 1, "max_selections": 1, "sort_order": 0,
    "options": [ { "id": "…", "name_en": "Large", "name_ar": "كبير", "price_delta": "20", "is_default": false, "sort_order": 0 } ] } ] } }
```

### `POST /products` — `products:write`

```bash
curl -X POST https://app.serveos.example/api/public/v1/products \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: 6c0e6a2e-2c7b-4a8e-9b1a-0f3c5d7e9a11" \
  -d '{ "category_id": "a2d4f6b8-1c3e-4a5b-8c7d-9e0f1a2b3c4d", "name_en": "Burger", "name_ar": "برجر", "base_price": "85.50", "sku": "BRG-1" }'
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `category_id` | uuid | yes | A category of this business |
| `name_en`, `name_ar` | string 1–200 | yes | |
| `base_price` | decimal string or number | yes | ≥ 0, at most 2 decimals |
| `description_en`, `description_ar` | string ≤ 2000 or null | no | |
| `image_url` | https URL or null | no | |
| `sort_order` | integer ≥ 0 | no | |
| `is_featured`, `track_stock` | boolean | no | |
| `brand`, `sku` | string ≤ 200 or null | no | |
| `stock_quantity` | integer ≥ 0 or null | no | |

`201` with `{ "data": <product> }`. New products start **unpublished**
(`is_published: false`), exactly as in the dashboard; publish with `PATCH`.
The plan's product limit applies (`403 quota_exceeded`). Fires a
`product.created` webhook.

### `PATCH /products/{id}` — `products:write`

Any subset of the create fields plus `is_published` (at least one). `200` with
the updated product. A price change is recorded as its own audit event.
Fires `product.updated`.

```json
{ "base_price": "90.00", "is_published": true }
```

## Categories

| | Scope | Body |
| --- | --- | --- |
| `GET /categories` | `products:read` | `limit`, `cursor` |
| `GET /categories/{id}` | `products:read` | |
| `POST /categories` | `products:write` | `name_en`, `name_ar` (required), `description_en`, `description_ar`, `image_url`, `sort_order` |
| `PATCH /categories/{id}` | `products:write` | any create field plus `is_active` |

```json
{ "data": { "id": "a2d4…", "name_en": "Drinks", "name_ar": "مشروبات", "description_en": null,
  "description_ar": null, "image_url": null, "sort_order": 0, "is_active": true, "created_at": "2026-12-09T09:00:00.000Z" } }
```

## Orders

Order payloads include the customer's name, phone, email and delivery address.
Each request that returns them is recorded in the business's audit log.

### `GET /orders` — `orders:read`

Query: `limit`, `cursor`, `status`, `payment_status`, `channel` (`web`, `pos`,
`whatsapp`), `branch_id`, `placed_after`, `placed_before` (ISO-8601).
Ordered by `placed_at`, newest first. List items omit `items`.

### `GET /orders/{id}` — `orders:read`

```json
{
  "data": {
    "id": "9b1e…", "number": 1042, "status": "confirmed", "channel": "web",
    "fulfillment_type": "delivery", "branch_id": "5c2a…",
    "payment_status": "unpaid", "payment_method": "cash", "payment_reference": null,
    "rx_review_status": "not_required",
    "customer": { "id": null, "name": "Mona", "phone": "+201012345678", "email": null },
    "delivery": { "area_id": "77aa…", "area_name": "Zamalek", "address": "12 Street, Flat 3" },
    "notes": null,
    "subtotal": "200.00", "discount_amount": "0", "vat_amount": "28.00",
    "service_charge_amount": null, "delivery_fee": "25.00", "total": "253.00",
    "scheduled_for": null, "cancel_reason": null,
    "placed_at": "2026-12-09T10:00:00.000Z", "updated_at": "2026-12-09T10:02:00.000Z",
    "items": [ { "id": "…", "product_id": "3f0c…", "variant_id": null, "name_en": "Margherita", "name_ar": "مارجريتا",
      "variant_name_en": null, "variant_name_ar": null, "unit_price": "100.00", "quantity": 2,
      "line_total": "200.00", "discount_amount": "0", "modifiers": [], "dimensions": null } ],
    "status_history": [ { "from": null, "to": "pending", "reason": null, "at": "2026-12-09T10:00:00.000Z" },
                        { "from": "pending", "to": "confirmed", "reason": null, "at": "2026-12-09T10:02:00.000Z" } ]
  }
}
```

`delivery` is `null` for pickup orders.

### `POST /orders/{id}/status` — `orders:write`

```bash
curl -X POST https://app.serveos.example/api/public/v1/orders/9b1e…/status \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "status": "preparing" }'
```

| Field | Type | Notes |
| --- | --- | --- |
| `status` | `confirmed`, `preparing`, `ready`, `out_for_delivery`, `completed`, `rejected`, `cancelled` | |
| `reason` | string ≤ 500 | optional; stored as the cancel reason for `cancelled` / `rejected` |

The same rules as the dashboard apply:

```
pending → confirmed | rejected | cancelled
confirmed → preparing | cancelled
preparing → ready | cancelled
ready → out_for_delivery (delivery) | completed (pickup) | cancelled
out_for_delivery → completed | cancelled
```

An illegal move is `409 invalid_transition`; moving an order whose offline
payment awaits verification to `ready`, `out_for_delivery` or `completed` is
`409 payment_not_verified`; an order awaiting pharmacist review can only be
cancelled or rejected. Cancelling restocks tracked items, WhatsApp orders get
their status message, and an `order.status_changed` webhook fires. `200` with
the updated order.

## Customers

Storefront customer accounts. Every request is recorded as a personal-data read.

| | Scope |
| --- | --- |
| `GET /customers` (`limit`, `cursor`) | `customers:read` |
| `GET /customers/{id}` | `customers:read` |

```json
{ "data": { "id": "c1d2…", "name": "Sara", "email": "sara@example.com", "phone": "+201099999999",
  "default_address": null, "trade_approved": false, "trade_discount_percent": null,
  "status": "active", "created_at": "2026-12-01T08:00:00.000Z" } }
```

## Delivery areas

### `GET /delivery-areas` — `delivery_areas:read`

All areas of all branches (optionally `?branch_id=`), unpaginated
(`next_cursor` is always `null`).

```json
{ "data": [ { "id": "77aa…", "branch_id": "5c2a…", "name_en": "Zamalek", "name_ar": "الزمالك",
  "delivery_fee": "25", "min_order_amount": "0", "eta_minutes": 40, "is_active": true, "sort_order": 0 } ],
  "next_cursor": null }
```

---

## Webhooks

The owner registers endpoints under **Settings → Webhooks**: an `https` URL
and the events to receive. The endpoint's **signing secret** (`whsec_…`) is
shown once.

### Events

| Type | When | `data` |
| --- | --- | --- |
| `order.created` | An order is placed (storefront, WhatsApp, POS). A POS sale's payload already carries its settled `payment_status` | `{ "order": <order> }` |
| `order.status_changed` | An order's status changes (dashboard, POS including voids, API, a customer cancelling their own order) | `{ "order": …, "previous_status": "pending" }` |
| `order.paid` | An order is marked paid, an offline payment is confirmed, a POS sale is fully paid, or a POS tender settles the bill | `{ "order": … }` |
| `order.refunded` | Money is refunded on an order (POS or dashboard), fully or partly | `{ "order": …, "previous_payment_status": "paid", "refund": { "id", "kind", "total_amount" } }` (`kind` is `full` or `partial`) |
| `product.created` | A product is created | `{ "product": <product> }` |
| `product.updated` | A product is updated | `{ "product": <product> }` |
| `webhook.test` | "Send test event" in the dashboard | `{ "message": "…" }` |

`<order>` is the same shape as `GET /orders/{id}` (with `items` and
`status_history`); `<product>` is the same shape as the products API.

**Customer personal data.** Order events always carry the customer's account
id (if any), the order notes and the payment reference. The customer's name,
phone, email and delivery address are sent **only if the owner ticked "Include
customer contact details"** for that endpoint; otherwise those fields are
present with `null` values. The owner must acknowledge what an endpoint will
receive before creating it. Every delivery batch that carried personal data is
recorded in the audit log (receiver, orders, field names). Event data is
deleted from ServeOS 30 days after the event; such an event can no longer be
retried.

### Request

```http
POST /your/endpoint HTTP/1.1
Content-Type: application/json
User-Agent: ServeOS-Webhooks/1
ServeOS-Event-Id: evt_5d0c2b1a9e8f4d3c2b1a0f9e8d7c6b5a
ServeOS-Event-Type: order.created
ServeOS-Timestamp: 1765274400
ServeOS-Signature: v1=4f0a…(64 hex)

{"id":"evt_5d0c2b1a9e8f4d3c2b1a0f9e8d7c6b5a","type":"order.created","created_at":"2026-12-09T10:00:00.000Z","api_version":"v1","data":{"order":{…}}}
```

### Delivery rules

- Acknowledge first, process later: answer with any **2xx** within **10 seconds** (ideally well under 5). Anything else — another status, a timeout, a connection error — is a failed attempt. Redirects are **not** followed (a 3xx is a failure).
- Failed deliveries are retried with exponential backoff (after about 1, 2, 4, 8, 16, 32 and 60 minutes); after **8** attempts in total the delivery is marked dead. The owner can **Retry** it from the dashboard.
- Delivery is **at least once** and **not ordered**. De-duplicate on `ServeOS-Event-Id`; use `order.updated_at` / `status_history` rather than arrival order.
- If most of an endpoint's last 20 deliveries took longer than **5 seconds**, it is **throttled** to one delivery a minute (events queue, none are dropped) and the owner is warned; full speed resumes once it answers quickly again.
- After **15 consecutive** failed attempts the endpoint is **disabled** and the owner is notified. Queued deliveries wait and resume when the owner re-enables it; no new events are queued while it is disabled.
- Deliveries leave within seconds of a storefront order, a POS sale, a dashboard or API change, otherwise within about 5 minutes.
- Endpoint URLs must be `https` on port **443 or 8443** and must resolve to public addresses: private, loopback, link-local and other reserved addresses are refused at registration and at every delivery. Deliveries never go through a proxy.

### Verifying signatures

`ServeOS-Signature` is `v1=` + hex HMAC-SHA256, keyed with the signing
secret, over `"<ServeOS-Timestamp>.<raw request body>"`. Verify against the
**raw** bytes you received (not re-serialized JSON), reject timestamps older
than 5 minutes, and compare in constant time.

Node.js ([`examples/verify-webhook.mjs`](./examples/verify-webhook.mjs) — the
same file ServeOS's end-to-end test runs against a real delivery):

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyServeOSWebhook(secret, rawBody, headers, nowSeconds = Math.floor(Date.now() / 1000)) {
  const get = (name) => (typeof headers.get === "function" ? headers.get(name) : headers[name]);
  const timestamp = Number(get("serveos-timestamp"));
  const signature = get("serveos-signature");
  if (!signature || !Number.isInteger(timestamp)) return false;
  if (Math.abs(nowSeconds - timestamp) > 300) return false;            // replay window
  const expected = "v1=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && timingSafeEqual(a, b);                // constant time
}
```

Python:

```python
import hmac, hashlib, time

def verify_serveos_webhook(secret: str, raw_body: bytes, headers) -> bool:
    ts, sig = headers.get("ServeOS-Timestamp"), headers.get("ServeOS-Signature")
    if not ts or not sig or not ts.isdigit() or abs(time.time() - int(ts)) > 300:
        return False
    expected = "v1=" + hmac.new(secret.encode(), f"{ts}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, sig)
```

## Operator notes (ServeOS deployment)

| Variable | Purpose |
| --- | --- |
| `WEBHOOK_SECRET_KEY` | 32 bytes (64 hex chars or base64) encrypting endpoint signing secrets at rest. **Required in production** to create or sign webhooks; dev and test use a fixed development key. Changing it makes existing endpoints' secrets unreadable (their deliveries fail with `secret_unavailable`; recreate the endpoints). |
| `PUBLIC_API_RATE_LIMIT_PER_MINUTE` | Optional; per key, default 120. |
| `PUBLIC_API_TENANT_RATE_LIMIT_PER_MINUTE` | Optional; per business across its keys, default twice the per-key limit. |
| `PUBLIC_API_UNAUTH_LIMIT_PER_MINUTE` | Optional; failed well-formed keys per address, default 30. |
| `CRON_SECRET` | Existing; also gates `GET /api/webhooks/worker`. |

The drain runs from `.github/workflows/webhook-worker.yml` every 5 minutes
(repo variable `WEBHOOK_WORKER_URL` + secret `CRON_SECRET`) with a daily
Vercel cron as backstop, and also right after public API writes and storefront
orders, POS sales and tenders, refunds and dashboard order changes (a short,
tenant-only drain). Each run is round-robin across businesses with a per-business
time budget and an overall deadline, so one slow receiver cannot delay the others.
The same tick deletes expired rate-limit windows and idempotency records,
empties webhook event data older than 30 days, and writes pending API
personal-data reads to the audit log.
