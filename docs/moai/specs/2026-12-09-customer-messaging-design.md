# G11 Customer messaging — design (issue #229)

Status: decided defaults, built on `fix/218-whatsapp-connect` (WhatsApp connect,
per-order opt-in, stop/start, status worker). Plan:
[`docs/moai/plans/2026-12-09-customer-messaging.md`](../plans/2026-12-09-customer-messaging.md).

Messaging customers has legal and cost consequences. Every rule below that
starts with **never** has its own test.

## 1. Two kinds of message

| | Transactional | Marketing |
|---|---|---|
| What | Order received, confirmed, ready, out for delivery, cancelled — about the customer's **own** order | Campaigns: offers, announcements, "we miss you" |
| Consent | The existing per-order consent: `orders.whatsapp_opt_in` for WhatsApp; for email, the customer typed an address into a checkout that says it is used for the receipt and order updates | A **separate, explicit, unticked** checkbox at checkout, recorded per customer **and channel** with time, wording, locale and the order it was given on (`marketing_consents`) |
| Turned on by | Store owner/manager: **Marketing → Order emails** (default **off**) | Store owner/manager: **Marketing → Campaigns** (default **off**) |
| Quiet hours | Not applied: the customer just placed the order and is waiting for it | Applied |
| Frequency cap | Not applied | Applied |
| Plan `messages_per_month` | Not metered here (PR #265 meters WhatsApp; email order updates are not counted in v1) | **Enforced** — one unit per message sent, reserved atomically before each send |
| WhatsApp outside 24 h | Approved **utility** template (existing) | Approved **marketing** template chosen by the merchant |

Defaults are off so that a store that never opens the Marketing page behaves
exactly as before: no new checkout field, no new email, no new worker effect.

### Where addresses come from

* Transactional email: `orders.customer_email`, else the signed-in customer's
  account email. POS orders: never (the till records no customer contact).
  `orders.customer_email` was documented as "fiscal document only"; that
  contract is widened to **messages about this order** (receipt and status),
  and **still never marketing**. Marketing never reads `orders.customer_email`:
  it reads the address stored on the consent row it was given with.
* The checkout email field is shown when the store files with ETA (unchanged)
  **or** has order emails or campaigns turned on. `placeOrder` keeps the
  address for an EG tenant (unchanged) or a tenant with either switch on.
* Templates are Arabic or English. Orders carry no locale on this base (the
  storefront shows both languages and has no dictionaries), so the **store's
  default locale** (`tenants.default_locale`) chooses. A future `orders.locale`
  takes precedence when it exists.

## 2. Marketing consent

* Checkout shows one unticked box when campaigns are on: "Send me offers from
  {store} by WhatsApp/email" — the channel words are only those that can
  actually be used (WhatsApp when the store has a connected number on a plan
  with WhatsApp; email when an address was typed). Meta requires the opt-in to
  name the business ([Meta, getting opt-in][optin]).
* Ticking it writes one `marketing_consents` row per applicable channel:
  `granted_at`, `channel`, `wording` (the exact English and Arabic sentence the
  server rendered — never text sent by the client), `locale`, `source =
  checkout`, `order_id`, `customer_id`, the address (email lower-cased, or the
  WhatsApp id) and the order's phone (used to match orders for segments and
  results). Granting again refreshes the row; every grant and withdrawal is an
  audit event, so the history is in the audit chain.
* Not ticked → nothing is written. An existing grant is not withdrawn by an
  unticked box (the customer did not ask to withdraw).

## 3. Opt-outs across both kinds

| Customer action | Transactional WhatsApp | Marketing WhatsApp | Transactional email | Marketing email |
|---|---|---|---|---|
| Sends **STOP** (and the existing synonyms) | stopped (existing `whatsapp_opt_outs`) | stopped (same record) **and** the WhatsApp marketing consent is withdrawn | — | — |
| Sends **START** | resumes | **does not** resume: needs a new checkout opt-in | — | — |
| Clicks the unsubscribe link in a marketing email (one click, no login; also RFC 8058 one-click POST) | — | — | continues | withdrawn |

* A customer who said STOP and later ticks the offers box again gets a fresh
  consent row, but nothing is sent on WhatsApp until they also send START: the
  STOP record outranks every consent.
* Every campaign message re-checks, at send time: the consent row is still
  `granted`, and for WhatsApp there is no `whatsapp_opt_outs` row.
* Meta also lets users stop marketing from the app; such a send is accepted
  and then reported `failed` (131050) by the status webhook, which lands in
  the campaign's "failed" count. Subscribing to `user_preferences` to record
  it as an opt-out is out of scope.

## 4. Quiet hours and frequency cap (marketing only)

* Quiet hours: **21:00–09:00 in the store's time zone** (`tenants.timezone`),
  editable per store (start/end hour). A batch that reaches quiet hours stops;
  its rows wait until the window ends. Scheduling into quiet hours is allowed:
  sending starts when the window ends.
* Frequency cap: at most **2 marketing messages per recipient per channel per
  rolling 7 days** across all campaigns (editable 1–7). A recipient over the cap
  is skipped (`frequency_cap`), not deferred — a late offer is not wanted.

## 5. Plan limits and cost

* `messages_per_month` is enforced through `src/server/entitlements`:
  `reserveUsage(tenant, "messages", n)` takes a per-tenant transaction lock,
  grants at most the remainder, and increments the same `usage_counters` row
  `checkUsage` reads. A recipient with no remaining allowance is skipped
  (`plan_limit`). Starter (limit 0) cannot send a campaign at all.
* WhatsApp campaigns need the `whatsapp` feature, a connected number and an
  approved template whose category is `MARKETING` on the default number's
  business account.
* Cost: Meta charges per **delivered** template message since 1 July 2025,
  by category and the recipient's country code, billed to the business
  account that sent it ([Meta, pricing][pricing]). The preview shows the
  recipient count and the warning "Meta bills your WhatsApp Business account
  for each marketing message delivered — about N messages". No price is shown:
  rates vary by country and change; ServeOS does not hold a rate card.
  Email campaigns cost ServeOS (Resend), not the merchant, and count against
  the same plan allowance.

## 6. Segments

Per tenant, only from consents `granted` on the campaign's channel (and, for
WhatsApp, not opted out). Orders are matched by the consent's phone
(`orders.customer_phone`, normalised at placement). Cancelled/rejected orders
never count.

* **All opted-in**
* **Repeat buyers**: 2+ `completed` orders
* **Lapsed buyers**: at least one order, none in the last N days (default 60)
* **Buyers of a product** / **of a category**: at least one order with a line
  of that product / of a product in that category

## 7. Campaigns

* Owner or manager (`marketing:manage`); every create/schedule/cancel and
  every settings change is audited.
* A campaign is one segment and one channel. Email: subject + plain-text body;
  rendered with a store-name header, escaped text, and a footer with the
  unsubscribe link. WhatsApp: an approved marketing template from the store's
  default number plus the values for its body variables.
* Draft → preview (recipient count, rendered sample, WhatsApp cost warning,
  remaining allowance) → **send now** or **schedule** → `scheduled` → the
  five-minute worker materialises recipients (`marketing_sends`, one row per
  address, unique per campaign) → `sending` → batches of 50 per tenant per
  tick → `completed`. Cancel stops what has not been sent.
* `marketing_sends` is the campaign outbox: every recipient's outcome is
  recorded there (sent, skipped with reason, failed with error, provider id).
  Failed sends retry up to 5 times on a doubling 5-minute backoff.
* Email marketing sends go straight to the `EmailProvider` from this worker
  (idempotency key = send row id) rather than through `notification_outbox`,
  so that consent, quiet hours, cap and allowance are checked at the moment of
  sending rather than when the row was queued.

## 8. Results

Per campaign: recipients, sent, delivered (email: Resend `delivered` events;
WhatsApp: `delivered`/`read` status callbacks), failed (send failures + email
bounces + WhatsApp `failed` callbacks), skipped by reason, opted out after
(consent withdrawn or WhatsApp STOP after the message was sent), and orders by
recipients within 7 days of their message (count and revenue, matched by
phone, cancelled/rejected excluded). Attribution is "placed after receiving",
not "caused by".

## 9. Out of scope

* SMS, push, abandoned-cart automation, A/B tests, per-recipient templates,
  rich email (images, HTML editor), merchant-authored WhatsApp templates
  (templates are created in Meta's WhatsApp Manager and appear here after
  Refresh).
* Meta `user_preferences` webhook; per-country WhatsApp price estimates.
* Metering transactional messages (PR #265).
* A customer-facing preference centre; re-subscribe from the unsubscribe page.
* Custom domains in email links (links use the store subdomain).
* Staleness check for queued transactional emails (an order cancelled after
  "confirmed" was queued still gets both emails, in order).

## 10. To confirm before going live (owner)

* The wording of the checkout box and the widened `orders.customer_email`
  purpose, with whoever advises on Meta policy and local privacy law (Egypt
  PDPL 151/2020; KSA PDPL) — UNVERIFIED here.
* The defaults: quiet hours 21–09, cap 2/7 days, lapsed 60 days.

[optin]: https://developers.facebook.com/docs/whatsapp/overview/getting-opt-in
[pricing]: https://developers.facebook.com/docs/whatsapp/pricing

## 11. Implementation notes (as built)

* Module `src/server/messaging/` (`index.ts` barrel): `settings`, `order-emails`,
  `consent`, `segments`, `campaigns`, `campaign-worker`, `campaign-render`,
  `results`. Tables `messaging_settings`, `marketing_consents`,
  `marketing_campaigns`, `marketing_sends` (FORCE RLS, hand-appended policies,
  migrations 0058–0060); `whatsapp_templates.category`/`body_text` (nullable
  columns on a small table).
* Shopper-facing strings live beside the checkout because this base has no
  storefront dictionaries: `src/app/checkout/checkout-messaging.ts` (email
  label), `src/app/checkout/checkout-marketing.ts` (offers box — the server
  imports it so the stored wording is the rendered wording), and
  `src/app/unsubscribe/[token]/unsubscribe-copy.ts`.
* Allowance: `reserveUsage` before each campaign send, `refundUsage` when the
  send then fails (a retry reserves again). Skipped rows reserve nothing.
* Campaign email is sent by the campaign worker directly (idempotency key =
  `marketing_sends.id`), with `List-Unsubscribe` and
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers
  (`EmailMessage.headers`, forwarded by the Resend provider).
* WhatsApp campaign sends are logged in `whatsapp_messages` (`kind:
  marketing`) so the existing status webhook stamps delivery.
* Not built: a WhatsApp send failing on a revoked token does not flag the
  number for reconnecting (the status worker's `recordSendFailure` is tied to
  its own queue); it is retried and then recorded as failed.
