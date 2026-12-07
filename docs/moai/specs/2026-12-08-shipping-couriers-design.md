# Shipping and Couriers (S6) — Design

**Date:** 2026-12-08 · **Issue:** #235 (part of #214) · **Base:** `feat/233-online-store-vertical` (S1)
**Status:** draft for spec review

## Why

S1 lets an online seller take an order shipped to an address, but "shipped" is a
button the merchant presses: ServeOS never talks to the courier. In Egypt the
parcel goes to Bosta or J&T Express, the courier collects the cash on delivery,
and a refused parcel comes back days later. Today the merchant re-types every
order into the courier's portal, watches the courier's tracking page, and
restocks returns by hand.

## Done when

An order goes from confirmed to delivered through courier updates alone, and a
refused parcel returns to stock. (Issue #235.)

## Decisions

### D1. One provider interface, three implementations

`src/server/shipping/couriers/` holds `CourierProvider`:

| Method | Does |
|---|---|
| `testConnection()` | one authenticated read; throws `CourierAuthError` on a refused key |
| `createShipment(input)` | creates the delivery with the cash-on-delivery amount; returns the courier's id and tracking number |
| `getLabel(ref)` | the airway bill as PDF bytes |
| `cancelShipment(ref)` | cancels/terminates at the courier |
| `track(ref)` | current courier status (raw code + text + time) |
| `verifyWebhook(headers, rawBody)` | true only when the courier's documented authentication holds |
| `parseWebhook(rawBody)` | raw events (status code, text, time, tracking number, dedupe key) |
| `trackingUrl(trackingNumber)` | the public tracking page, or null when the courier documents none |

HTTP goes through a `CourierTransport` (`request({method,url,headers,body}) →
{status, body}`): `FetchTransport` in production, a recording fake in tests. No
test and no development path calls a courier endpoint.

- **`FakeCourier`** — deterministic, in-process, for tests, local development and
  Playwright. Offered in settings only when `COURIER_FAKE_ENABLED=true` or
  `NODE_ENV` is not `production`. Its webhook token is checked exactly like Bosta's.
- **`BostaCourier`** — built from Bosta's public API (`docs.bosta.co`, OpenAPI
  `api.yaml` v2.0.0). See *Bosta* below.
- **`JntCourier`** — built from J&T Express Egypt's open platform
  (`open.jtjms-eg.com`). See *J&T* below.

Each provider is constructed per courier account with the decrypted
credentials and a transport: `courierFor(account, credentials, transport)`.

### D2. Merchant-owned credentials

New tenant table `courier_accounts` (FORCE RLS, isolation policy, isolation
test): one row per tenant per courier — `courier`, `credentials_ciphertext`,
`credentials_hint`, `endpoint_key`, `environment`, `last_tested_at`,
`last_test_ok`, `connected_by_user_id`, timestamps.

- **Encrypted at rest:** AES-256-GCM with a random 96-bit IV per write, key from
  `COURIER_CREDENTIALS_KEY` (32 bytes, base64). Stored as
  `v1:<iv>:<tag>:<ciphertext>` (base64). Tenant id and courier are bound as
  additional authenticated data, so a ciphertext copied to another tenant's row
  does not decrypt. No key → connecting is refused (`courier_not_configured`);
  nothing falls back to plaintext.
- **Write-only:** no read path returns credentials. Settings show the courier,
  "Connected", the hint (last four characters of the API key / account number),
  the last test result and the webhook URL. Replacing credentials means
  re-entering all of them.
- **Never logged:** provider errors carry the HTTP status and the courier's
  error code/message only; request headers and bodies are never put in an error,
  a log line or an audit event. A test asserts a failing call's error text
  contains no credential.
- **Owner only:** connect, test and disconnect require the new permission
  `couriers:manage`, held by `owner` alone (credentials are a money-moving
  secret). Sending to a courier uses the existing `orders:manage`.
- **Audited:** `courier.connected`, `courier.tested`, `courier.disconnected` (no
  credential in metadata — only the courier and the hint).
- **Disconnect** deletes the row (the ciphertext is gone, not flagged) and its
  webhook route. Shipments keep their history; status sync for them stops.

### D3. Shipments

New tenant table `shipments` (FORCE RLS): `order_id` (FK, cascade),
`courier_account_id` (FK, set null on disconnect), `courier`,
`courier_shipment_id`, `tracking_number`, `tracking_url`, `cod_amount`
(numeric string), `courier_status` (raw code), `courier_status_text` (raw text),
`courier_status_at`, `milestone` (normalised, nullable), `state`
(`active`|`cancelled`), `picked_up_at`, `out_for_delivery_at`, `delivered_at`,
`returned_at`, `notified` (jsonb of milestone → time, so each customer message
goes once), timestamps.

- At most one **active** shipment per order (partial unique index).
- `(tenant_id, courier, tracking_number)` unique.
- `shipment_events` (FORCE RLS): every raw courier event, webhook or poll —
  `courier`, `source`, `dedupe_key`, `raw` (jsonb), `courier_status`,
  `milestone`, `occurred_at`, `received_at`, `applied`. Unique on
  `(tenant_id, courier, dedupe_key)` → a redelivered webhook is a no-op.
- Webhook routing: `courier_webhook_endpoints(endpoint_key PK, tenant_id,
  courier)` — **no RLS**, like `whatsapp_accounts`: the route has to find the
  tenant before it can enter `withTenant`. It holds no secret.

### D4. Order states for the shipping path

`order_status` gains `awaiting_pickup`, `in_delivery`, `delivered`, `returning`,
`returned` (`ALTER TYPE … ADD VALUE`, lifted and committed first by the
migration runner; no table rewrite).

`nextStatuses(from, fulfillment, { hasShipment })`:

- **Without a shipment** every path is exactly today's — including `shipping`,
  whose `ready → out_for_delivery → completed` ("Mark shipped") stays for
  merchants who ship without an integrated courier. The existing tests stay.
- **With a shipment** (fulfilment `shipping` only):
  `confirmed | preparing | ready → awaiting_pickup` (sending to the courier;
  only `sendToCourier` makes this move, in the same transaction as the shipment
  row) · `awaiting_pickup → in_delivery | delivered | returning | cancelled` ·
  `in_delivery → delivered | returning` · `returning → returned`.
  `delivered` and `returned` are terminal.
- Courier states are **never** offered as dashboard buttons and
  `transitionStatus` refuses them (`InvalidTransitionError`): only the courier
  sync moves them. The dashboard keeps *Cancel* while `awaiting_pickup`, which
  cancels at the courier first.
- Pickup, delivery and restaurant orders cannot reach a courier state:
  `hasShipment` is ignored for any fulfilment other than `shipping`, and
  `sendToCourier` refuses them (`courier_not_applicable`).

**Milestones and mapping.** Each provider maps its raw status to a milestone:
`awaiting_pickup`, `picked_up`, `in_transit`, `out_for_delivery`,
`delivery_failed`, `delivered`, `returning`, `returned`, `cancelled` — or
**null** for anything it does not know (stored and shown raw, never guessed).
Milestone → order status: `awaiting_pickup`→`awaiting_pickup`;
`picked_up | in_transit | out_for_delivery | delivery_failed`→`in_delivery`;
`delivered`→`delivered`; `returning`→`returning`; `returned`→`returning` then
`returned` (two history rows); `cancelled`→`cancelled` only from
`awaiting_pickup`. A mapped move the state machine does not allow (an old event
arriving late) is stored, not applied.

**Order-safety.** An event older than the shipment's `courier_status_at` updates
nothing but its own row. Forward-only transitions make a late "in transit" after
"delivered" harmless. Each sync runs under a row lock on the shipment.

**Customer notifications** go on the existing channels: the WhatsApp status
queue (orders placed through WhatsApp; same 24-hour-window rules as today) and
the live order page (realtime `orders.changed`). Messages: *shipped* (first
`picked_up`/`in_transit`), *out for delivery*, *delivered*, each at most once
per shipment. `orders.customer_email` is **not** used: its contract restricts it
to fiscal documents.

### D5. Sending to a courier

- `sendToCourier(tenantId, orderId, { courier }, actor)`: refuses unless the
  order is `shipping`, has no active shipment, is in `confirmed | preparing |
  ready`, its payment is `unpaid` or `paid` (not `pending_verification`,
  `partially_paid` or refunded — the cash to collect would be unclear), no
  prescription review is pending, and the courier is connected. The cash-on-delivery amount is the order's **server** total when
  `paymentStatus` is `unpaid`, and `0` when it is `paid` (a prepaid order is not
  collected twice). The courier call is made **outside** the database
  transaction; the shipment row and the `awaiting_pickup` transition then commit
  together. If that commit fails after the courier accepted, the courier
  shipment is cancelled best-effort and the failure is logged without
  credentials. Audited `shipment.created`.
- **Single:** a "Send to courier" card on the dashboard order page (courier
  select when more than one is connected), plus "Print label" (PDF stream route)
  and the tracking number.
- **Bulk:** a checkbox column on the orders list for shippable orders and a
  "Send selected to courier" action. Each order is sent independently; the
  result lists sent orders and refused ones with the reason. Cap: 50 per action.
- **Label:** `GET /dashboard/orders/[id]/label` → `application/pdf`, fetched from
  the courier on demand (not stored).

### D6. Status sync

- **Webhook:** `POST /api/couriers/[courier]/webhook/[endpointKey]`. The tenant
  comes from `courier_webhook_endpoints` (the key is random, 32 bytes, unique per
  connection), never from the body. Then the provider verifies as documented
  (Bosta: the custom header we registered; J&T: the `digest` header). Wrong
  token → 401 and nothing stored. Each event is stored raw, deduplicated, and
  applied in order; an event for a tracking number this tenant does not own is
  stored with `shipment_id` null and changes nothing. Always 200 after
  verification, so a courier does not retry forever over an unknown parcel.
- **Polling fallback:** `GET /api/couriers/worker` (CRON_SECRET-gated, like the
  fiscal worker, driven by a GitHub Actions schedule every 30 minutes) polls
  `track()` for active shipments whose last event is older than 2 hours and
  that are not terminal, oldest first, capped per run. Same apply path as the
  webhook.

### D7. Returns

When an order reaches `returned`:

1. **Stock** is added back through the inventory module
   (`reverseOrderDeductions`, the same ledger reversal a cancellation uses;
   idempotent).
2. **Payment status — cash on delivery (`unpaid`):** stays `unpaid`; the
   shipment records `cod_collected = false`. `markPaid` refuses a `returned`
   order, so no one can mark uncollected cash as received.
3. **Revenue:** `returned` joins `cancelled`/`rejected` in the analytics `SOLD`
   filter. A `returning` order still counts until the courier confirms the
   return: the order is not reversed until the parcel is back.
4. **Fiscal:** an online order's e-receipt is only issued once it is paid
   (`reconcileMissingReceipts` skips `unpaid`), so a returned COD order has no
   receipt and needs no return document; a test proves none is queued.
5. **Prepaid returned order** (`paid`, e.g. InstaPay/wallet confirmed): it is
   **not** refunded automatically. There is no payment gateway on this base to
   send money back, and every refund row names the staff member who issued it.
   The order page shows **"Returned — refund owed: <amount>"**, the owner gets an
   in-app notification, and a **"Refund returned order"** form (method +
   reference, `pos:refund`) records it through the existing `issueRefund`, which
   restocks nothing more (stock already came back in step 1), sets
   `paymentStatus = refunded`, and — if the sale had an e-receipt — enqueues the
   fiscal `return_receipt` through the existing family-aware path. Online orders
   have no tender rows, so for a `returned` order only the refundable ceiling
   is the order total; every other order keeps today's tender-based ceiling.

### D8. Customer order page

The shopper's order page (`/order/[token]`) shows, for a shipped order with a
shipment: courier name, tracking number and the courier's tracking link
(opens in a new tab, `rel="noopener noreferrer"`), plus the courier states in
the progress steps. Strings in `src/lib/i18n` (en + ar, parity test).

### D9. Decisions made while building (recorded here so review sees them)

- **Delivered COD stays `unpaid`.** The courier holds the cash until it settles
  with the merchant; `cod_collected = true` records the collection, and the
  merchant marks the order paid when the money arrives (as with branch delivery
  today). Marking it paid on delivery would also start the ETA receipt clock
  before ServeOS knows the money arrived. COD settlement reconciliation is out
  of scope.
- **J&T needs a sender block and a parcel weight** at connect (non-secret,
  stored in `courier_accounts.settings`): the catalogue has no weights and an
  online store's implicit branch has no address.
- **Bulk send** is a "Ready to send to a courier" panel above the orders table
  (server-rendered list of sendable shipped orders, checkboxes, courier select),
  not checkboxes inside the live-polling table.
- **Polling dedupe** is per distinct status (`<tracking>:poll:<code>`), so an
  unchanged status is stored once however often it is polled.
- **Webhook responses** after verification are always the courier's documented
  acknowledgement, including for a tracking number the tenant does not own.

## Bosta (docs.bosta.co, OpenAPI v2.0.0)

- Base `https://app.bosta.co/api/v2`; header `Authorization: <apiKey>` (no
  Bearer). — get-your-api-key
- Create: `POST /deliveries?apiVersion=1`, `type: 10` (deliver), `cod` in EGP
  (max 30,000), `dropOffAddress {city, cityId, districtName, firstLine,
  buildingNumber?, floor?, apartment?, secondLine?}`, `receiver {firstName,
  lastName?, phone}`, `businessReference` = ServeOS order number,
  `webhookUrl`, `webhookCustomHeaders`. Response `data._id`,
  `data.trackingNumber`. — api.yaml `BusinessadddeliveryRequest`,
  `AddressCreateDelivery`
- `cityId` from `GET /cities?countryId=60e4482c7cb7d4bc4849c4d5` (`data.list[]
  {_id, name, nameAr}`), matched to the governorate with `areaKey`. No match →
  `courier_address_unsupported`.
- Label: `POST /deliveries/mass-awb {trackingNumbers, requestedAwbType: "A6",
  lang}` → base64 PDF. — print-awbs
- Cancel: `DELETE /deliveries/business/{trackingNumber}/terminate`. — api.yaml
- Track: `GET /deliveries/business/{trackingNumber}` → `state {code, value}`,
  `type`. — api.yaml
- Webhook: POST on status change; auth is **only** a static custom header we
  choose (`webhookCustomHeaders`). We send `X-ServeOS-Courier-Token:
  <HMAC-SHA256(key, endpointKey)>` and compare in constant time. — get delivery
  status via webhook
- States (webhook page): 10, 11, 20 → `awaiting_pickup`; 21 → `picked_up`; 24,
  30 → `in_transit`; 41 → `out_for_delivery` for `SEND`, `returning` for `RTO`;
  45 → `delivered` (`SEND`); 46 → `returned`; 47 → `delivery_failed`; 48, 49 →
  `cancelled`; any state with type `RTO` before 46 → `returning`. Unmapped (raw):
  22, 23, 25, 40, 60, 100–105 and anything new.

## J&T Express Egypt (open.jtjms-eg.com)

- Base `https://openapi.jtjms-eg.com/webopenplatformapi/api`, POST
  form-encoded `bizContent=<json>`; headers `apiAccount`, `digest =
  base64(md5(bizContent + privateKey))`, `timestamp` (ms). Business `digest`
  inside bizContent `= base64(md5(customerCode + UPPER(hexMD5(password +
  "jadada236t2")) + privateKey))`. — #/apiDoc/index, #/helpCenter
- Create: `order/addOrder` — `txlogisticId` (ServeOS shipment id), `expressType
  "EZ"`, `deliveryType "04"`, `serviceType "01"` (door-to-door pickup),
  `orderType "2"` (monthly settlement), `payType "PP_PM"`, `goodsType "ITN16"`,
  `weight`, `totalQuantity 1`, `operateType 1`, `itemsValue` = COD amount,
  `priceCurrency "EGP"`, sender = the store, receiver = the shopper
  (`countryCode "EGY"`, `prov` = governorate, `city`, `area`, `street`).
  Response `billCode`. — #/apiDoc/orderserve/create
- Label: `order/printOrder {billCode, printSize 0, printCod 1}` →
  `data.base64EncodeContent`. — #/apiDoc/orderserve/expressquery
- Cancel: `order/cancelOrder {orderType "2", txlogisticId, reason}`. — cancel
- Track: `logistics/trace {billCodes}` → `details[] {scanTime, scanType,
  scanTypeCode, desc}`. — #/apiDoc/logistics/query
- Push: trajectory push and order-status push, form-encoded `bizContent`, same
  three headers; reply `{"code":"1","msg":"success","data":"SUCCESS"}`. —
  #/apiDoc/logistics/statusFeedback, #/apiDoc/orderserve/statusFeedback
- Mapping on `scanType` (Chinese as documented, and the English strings in the
  Egypt sample): 快件揽收 / "Pickup scan" → `picked_up`; 发件扫描, 到件扫描,
  入仓扫描, 出仓扫描, 入库扫描, 出库扫描 / "Sending scan", "Station arrival" →
  `in_transit`; 派件扫描 / "Delivery scan" → `out_for_delivery`; 快件签收 /
  "Signing scan" → `delivered`; 问题件扫描 → `delivery_failed`; 退件扫描 →
  `returning`; 退件签收 → `returned`. Order-status push: 已调派业务员 →
  `awaiting_pickup`; 已揽收, 已取件 → `picked_up`; 已取消 → `cancelled`. Anything
  else raw.

## UNVERIFIED ledger

Nothing here was confirmed by a call to a courier; every rule comes from
documentation only.

| # | Item | Why unverified | Effect in code |
|---|---|---|---|
| U1 | Bosta staging host (`stg-app.bosta.co`) | only in Bosta's 2021 v0 Node SDK README, not the v2 docs | `environment: sandbox` uses it; flagged in settings as unverified |
| U2 | Bosta mass-AWB response wrapper (raw base64 body vs JSON `data`) | spec lists `200 OK` with no schema; how-to says "base64-encoded PDF" | parser accepts both; anything else → `courier_label_unavailable` |
| U3 | Which Bosta states allow terminate | not documented | we call it only from `awaiting_pickup`; a refusal is shown to the merchant |
| U4 | Bosta webhook retries, source IPs | not documented | idempotent store; no IP allow-list |
| U5 | Bosta public tracking URL per shipment | only `https://bosta.co/tracking-shipments` is linked, with no parameter pattern | we link that page as-is and show the tracking number beside it; no per-shipment URL is invented |
| U6 | Bosta `cod` for prepaid orders = 0 accepted | `cod` is required; 0 not shown in examples | we send 0 |
| U7 | J&T webhook URL registration | not self-service in public docs; set by J&T staff | settings show the URL for the merchant to give J&T |
| U8 | J&T push `digest` verification rule | docs show the same headers as requests but never say "verify base64(md5(bizContent+privateKey))" | we verify that way; a wrong digest is 401 |
| U9 | J&T `orderType`, `serviceType`, `billCode` in addOrder response | in samples, not in the field tables | used as in the samples |
| U10 | J&T allowed cancel states | inferred from error 145003201 "Picked up status can not be modified" | cancel only from `awaiting_pickup` |
| U11 | J&T `scanType` English strings beyond the sample | only five appear in the Egypt sample | unknown strings stay raw |
| U12 | J&T tracking link `https://www.jtexpress-eg.com/trajectoryQuery?waybillNo=` | read from the site's JS bundle, not a documented page | used; marked unverified in code |
| U13 | Rate limits (both couriers) | not documented | bulk send is sequential, capped at 50; poll capped per run |
| U14 | Bosta connection test on `GET /pickup-locations` with the raw API key | api.yaml's global security names a Bearer scheme; the how-to pages send the raw key | 401/403 read as refused credentials |
| U15 | J&T connection test | the docs have no "ping"; a trace query for an impossible waybill exercises the signature | a documented signature error (145003031/145003030) is refused credentials |
| U16 | J&T times (`scanTime`, `time`) are Cairo wall-clock | the docs give no zone | parsed as Africa/Cairo |

## Out of scope

- Pickup requests (Bosta `POST /pickups`; J&T has none — pickup rides on
  addOrder's `serviceType 01`). The merchant schedules pickups in the courier's
  portal. Interface slot documented, not built.
- Courier city/district pickers at checkout (Bosta district ids). Addresses are
  matched by governorate name; districts are sent by name.
- Automatic refunds for prepaid returns (no gateway on this base).
- Exchanges, customer-return pickups (Bosta types 25, 30), cash-collection-only
  orders, partial deliveries.
- COD settlement reconciliation (Bosta/J&T payouts against delivered orders).
- Customer emails for shipping updates (needs a consent decision on
  `customer_email`) and WhatsApp template messages to web customers.
- Courier rate shopping and shipping-fee quotes from the courier.
- A second dashboard package (#281, bulk printing / order operations) — this
  package has its own minimal multi-select.

## Environment variables

| Name | Purpose |
|---|---|
| `COURIER_CREDENTIALS_KEY` | 32-byte base64 key for credential encryption and webhook tokens. Required to connect a courier. |
| `COURIER_FAKE_ENABLED` | `true` offers the fake courier in production builds (Playwright against a production build). |
| `APP_BASE_URL` | Public origin used to build webhook URLs given to couriers (falls back to `https://<ROOT_DOMAIN>`). |
| `CRON_SECRET` | existing; gates `/api/couriers/worker`. |

## Testing

- Unit: state machine (every existing case unchanged; shipment path; other
  fulfilments never reach courier states); Bosta and J&T mappings (every
  documented code, unknown → null); J&T signing against the documentation's own
  worked example; encryption round trip, tamper and cross-tenant AAD failure;
  webhook verification (good, wrong, missing token).
- Providers against a recording transport: request shape for create (COD,
  address), label, cancel, track; error mapping without credentials in text.
- Integration (DB): connect/test/disconnect + audit + RLS isolation for all
  three tables; `sendToCourier` single and bulk with refusals; webhook ingest
  idempotent and order-safe; polling; returns (stock back, COD unpaid, no fiscal
  doc for unpaid, prepaid refund owed → refund enqueues `return_receipt` when an
  e-receipt exists); revenue excludes `returned`; customer page view model.
- Playwright: send an order to the fake courier and apply a delivered update,
  if the e2e environment runs.
