# G1 — Tracking and attribution (design)

Issue #223, part of #214. Branch `feat/223-tracking-attribution`, stacked on `feat/260-customer-accounts`.

## Goal

A merchant pastes their Meta, TikTok, Snap and Google ids into the dashboard; the storefront then reports
page view, view content, add to cart, initiate checkout and purchase to those vendors (browser), Meta and
TikTok also receive the purchase server-side with the same event id so the two copies deduplicate, and every
web order records where the shopper came from.

Done when: with a fake Meta provider, one purchase produces a browser event and a server event with the same
event id, and the order shows its campaign.

## Decisions (defaults the owner asked us to take)

| # | Decision | Why |
|---|---|---|
| D1 | New module `src/server/tracking/` behind `index.ts`; settings in a typed table `tracking_settings` (one row per tenant, FORCE RLS), not the `tenant_settings` jsonb. | It holds ciphertext columns and is read on every storefront render; a typed row is validated once and never leaks into the general settings blob that other screens read. |
| D2 | Tokens (Meta Conversions API, TikTok Events API) are **encrypted at rest with AES-256-GCM** under a deployment key `TRACKING_SECRET_KEY` (32 bytes, base64). The additional authenticated data binds each ciphertext to its tenant and field, so a copied ciphertext does not decrypt under another store. | ETA credentials (`src/server/fiscal`) are *not* encrypted: the row stores an `env://ETA_<TENANT>__…` reference and the secret lives in the deployment environment. That suits a once-per-tenant, operator-assisted fiscal setup; it does not suit a merchant who pastes an ad token into a form. We keep fiscal's **masking rule** verbatim: a saved token is write-only — every read returns `hasMetaCapiToken`/`hasTiktokEventsToken`, audit metadata names the fields that changed, never their values, and no log line contains a token. Without the key a token cannot be saved (form error) and the relay records `secret_key_missing` instead of sending. |
| D3 | Permission `tracking:manage`, **owner only**. | The tokens can redirect purchase data, including hashed contact details, to an ad account the merchant does not own; same reasoning that made `fiscal:manage` owner only. |
| D4 | Pixel ids are validated to strict patterns on save **and** again before they reach the browser: Meta `^\d{10,20}$`, TikTok `^[A-Z0-9]{15,30}$`, Snap UUID, GA4 `^G-[A-Z0-9]{4,16}$`. An id that fails is dropped, never escaped and written. (`src/lib/tracking/ids.ts`) | No tenant text is ever interpolated into script. The loaders are typed TypeScript queue stubs, and the vendor file is loaded with `next/script` (`afterInteractive`, the framework default for tags); the only place an id appears is a validated URL query (`sdkid`, `id`). |
| D5 | **Consent is required by default.** No vendor script loads and nothing is relayed server-side until the shopper presses *Accept* on a small bilingual notice. The choice is a first-party cookie `serveos_consent=granted|denied`, one year. Declining is remembered as firmly as accepting. | Safest default across EG/SA/EU shoppers. The owner may relax it per market later (a per-tenant "implied consent" flag); that is out of scope here and the notice is the only switch. |
| D6 | Browser events go through one dispatcher. Each event gets one id (`crypto.randomUUID()`) shared by every vendor that deduplicates (Meta `eventID`, TikTok `event_id`, Snap `client_dedup_id`); GA4 has no event-id deduplication and gets only its documented parameters. The purchase id is deterministic: `purchase-<orderId>`, so the confirmation page and the server derive the same value without storing it. | Meta and TikTok deduplicate on (event name, event id) within 48 h. |
| D7 | Event names: page view → `PageView` / `ttq.page()` / `PAGE_VIEW` / `page_view` (GA4 is configured with `send_page_view: false` and the dispatcher sends one `page_view` per navigation with `page_location` and `page_title`, because the storefront navigates client-side); view content → `ViewContent` / `ViewContent` / `VIEW_CONTENT` / `view_item`; add to cart → `AddToCart` / `AddToCart` / `ADD_CART` / `add_to_cart`; initiate checkout → `InitiateCheckout` / `InitiateCheckout` / `START_CHECKOUT` / `begin_checkout`; purchase → `Purchase` / `CompletePayment` / `PURCHASE` / `purchase`. | TikTok's own GTM templates map `purchase` to `CompletePayment`; server and browser use the same names. |
| D8 | Server relay covers **purchase only**, Meta and TikTok only. Rows go to a `tracking_event_outbox` on the order's own transaction (the `whatsapp_status_queue` discipline: claim with `FOR UPDATE SKIP LOCKED` and a stall deadline). The order route drains its tenant with `after()` once the response is sent; **`/api/tracking/worker` drains every tenant every five minutes**, called by `.github/workflows/tracking-worker.yml` (Vercel Hobby rejects sub-daily crons; the workflow fails loudly when `TRACKING_WORKER_URL` or `CRON_SECRET` is missing); the daily `/api/notifications/worker` drain stays as a backstop. **Retryable** errors (network, HTTP 429/5xx, a missing deployment key) back off `2^attempts` minutes — 2, 4, 8 … 128 — for up to 8 attempts (about four hours). **Non-retryable** errors (any other 4xx such as a bad token or malformed event, a TikTok `code ≠ 0`, a token that no longer decrypts) stop at once. A row that stops is `abandoned`, audited (`tracking.relay_failed`), and the owner gets an in-app `system_alert` **once per cause per 24 hours** (cause = vendor + error's leading token, e.g. `meta:HTTP 400`). Unique `(tenant_id, provider, event_id)` makes a purchase relay at most once per vendor. | Sends never delay or fail checkout; a short vendor outage costs minutes, not a day; a dead token is one alert, not one per order. |
| D9 | Per-tenant `purchase_trigger`: `placed` (default) or `completed`. With `completed` the server event is enqueued when the order reaches `completed` (dashboard or any other caller of `transitionStatus`), and the confirmation page sends no browser purchase — the order is not a purchase yet. Only `channel = 'web'` orders are ever relayed; POS and WhatsApp orders are untouched. | Cash-on-delivery stores lose many placed orders; they want ads optimised on delivered ones. |
| D10 | Hashing follows each vendor: SHA-256 hex of trimmed lower-case email; phone as digits with country code, no `+` and no leading zeros for Meta, `+`-prefixed E.164 for TikTok, then SHA-256; `external_id` = SHA-256 of the order's customer id or phone. Never hashed: IP, user agent, `fbc`, `fbp`, `ttclid`, `ttp`. `fbc` = `fb.1.<first-seen ms>.<fbclid>` with the click id unmodified. Raw contact details never enter the outbox — only the hashes. | Meta customer-information parameters page; TikTok's server GTM template. |
| D11 | Attribution lives in a **table** `order_attribution` (1:1 with `orders`, FORCE RLS), not columns on `orders`. | Only web orders have it; POS orders (the bulk for many tenants) and the till's sync path keep the same row shape; 15 text columns do not widen the hottest table; it can be purged on its own schedule; the orders list filters through an indexed `(tenant_id, source)` lookup. |
| D12 | Captured on the shopper's first page view of a session (sessionStorage `serveos_attr`): `utm_source/medium/campaign/term/content`, `fbclid`, `ttclid`, `gclid`, the referrer (only when it is another site) and the landing path. Sent with the order POST; the server re-sanitises: control characters removed, trimmed, cut to 200 characters (referrer and landing path 500), referrer must be an http(s) URL. A derived `source` (`utm_source`, else `facebook`/`tiktok`/`google` from a click id, else the referrer host, else `direct`) is stored for filtering. | Attribution is first-party data for the merchant's own reports, so it is captured regardless of consent; it reaches a vendor only through the consent-gated relay. |
| D13 | The relay context needed later (client IP, user agent, `_fbp`, `_ttp`, the page URL) is stored on the attribution row **only when consent was granted** at placement. | The `completed` trigger needs it days later; without consent there is nothing to keep. |
| D14 | Content security policy: the app sets none today (no header in `next.config.ts`, `vercel.json` or `src/proxy.ts`), so item 7 is a no-op. The vendor origins are listed in `VENDOR_ORIGINS` (`src/lib/tracking/loaders.ts`) so a future CSP can be built from them per tenant. | |
| D15 | **No Google Tag Manager container** (decided 2026-12-07 in review; the id field, loader and `gtm_container_id` column are removed — migration `0064`). GA4, Meta, TikTok and Snap stay. | After consent a GTM container runs any script its owner adds in the container UI. The store host (`{slug}.serveos.tech`) is same-site with the merchant dashboard (`app.serveos.tech`) and the app sets no content security policy, so a container is arbitrary merchant script on the platform's own domain. The other four are fixed vendor files whose only tenant input is a validated id. **It could return** when either (a) stores are served on a per-tenant custom domain that is a separate site from the platform, or (b) storefront responses carry a strict CSP that confines script to the vendor origins (D14) and keeps tenant pages away from platform cookies. |
| D16 | **First-party visitor id.** On the first storefront visit the browser gets `serveos_vid` = a random UUID (host-only cookie, no `Domain`, 13 months, `SameSite=Lax`, `Secure` on https). The order route reads it and stores it as `order_attribution.visitor_id` **regardless of advertising consent**. It is never sent to a vendor, never part of a relay payload, and not a vendor cookie. (`src/lib/tracking/visitor.ts`) | Issue #223 asks for a visitor id on the order's attribution. **Legal-basis assumption — a default for the owner to confirm:** a strictly first-party, randomly generated identifier used only for the merchant's own attribution reporting, not shared with any third party and not used to profile across sites, is treated as audience measurement that does not need ad consent (in the spirit of the EU ePrivacy measurement exemption as applied by e.g. the CNIL, and as legitimate interest under GDPR/Egypt's PDPL/Saudi PDPL). If the owner's counsel disagrees for a market, gate `ensureVisitorId()` behind the same consent as the vendor tags. |
| D17 | **Retention (defaults for the owner to confirm).** A daily purge (`src/server/tracking/retention.ts`, on `/api/notifications/worker`) clears `client_ip` and `user_agent` on attribution rows older than **90 days** (campaign, source and visitor id stay), and deletes outbox rows that are finished with — `sent`, `abandoned` or `skipped` — older than **30 days**. Queued or retrying rows are kept. Each store gets one `tracking.data_purged` audit event when something was removed. | The relay context is needed at most for the `completed` trigger (days); hashed payloads have no use once delivered or given up. |
| D18 | **Consent withdrawal.** Once a choice is recorded, every storefront page shows a small "Cookie choices" link at its foot that reopens the notice. Declining after accepting (`recordConsent`, `src/lib/tracking/consent-browser.ts`) records `denied`, expires the vendor cookies the tags set in the shopper's browser (Meta `_fbp`/`_fbc`, TikTok `_ttp`/`ttcsid*`/`_tt_enable_cookie`, GA4 `_ga`/`_ga_*`, Snap `_scid`/`_scid_r`/`_sctr`/`_scsid`) on the host and every parent domain, and reloads the page, so the next page has no vendor script. An order placed afterwards carries no consent, so nothing is relayed server-side. The confirmation page marks a purchase as reported only once consent is granted. | Withdrawing must be as easy as giving consent. Vendor cookies on the vendors' own domains (third-party) cannot be removed by the storefront. Snap publishes no cookie list; its names are the ones its script is observed to set. |

## Vendor formats used (documentation read 2026-12-07)

- Google tag for GA4 (browser): `https://www.googletagmanager.com/gtag/js?id=<G-…>`, then `gtag('js', new Date())`
  and `gtag('config', '<G-…>', { send_page_view: false })` — the snippet Google documents for platforms that install a
  customer's tag (developers.google.com/tag-platform/devguides/gtag-integration). Google's general install page
  (developers.google.com/tag-platform/gtagjs/install) now shows a `gtm.js?id=` loader and calls `gtag('config')`
  deprecated, while stating that existing snippets with `config` keep working; we use the integration guide's form
  because it activates the measurement id from the page without the merchant configuring anything in Google's UI.
  Page views: `gtag('event', 'page_view', { page_location, page_title })`, `page_location` a full URL
  (developers.google.com/analytics/devguides/collection/ga4/views). Ecommerce: `view_item`, `add_to_cart`,
  `begin_checkout` with `currency`, `value`, `items[]` (`item_id`, `item_name`, `price`, `quantity`); `purchase` adds
  `transaction_id` (developers.google.com/analytics/devguides/collection/ga4/ecommerce?client_type=gtag). A merchant
  whose GA4 stream has Enhanced Measurement's "page changes based on browser history events" on should turn it off,
  or client-side navigations count twice (same views page).
- TikTok pixel base code: the stub's method list includes `holdConsent`, `revokeConsent`, `grantConsent`
  (business-api.tiktok.com/portal/docs/pixel-cookie-consent-mode/v1.3; that page renders client-side and was read
  through the search index's copy). We load the pixel only after consent, so none of them is called.

- Meta Conversions API: `POST https://graph.facebook.com/v27.0/<PIXEL_ID>/events?access_token=…`, body
  `{ data: [{ event_name, event_time (s), event_id, event_source_url, action_source: "website", user_data, custom_data: { currency, value, content_ids, content_type, order_id } }], test_event_code? }`.
  `event_source_url` is required for website events. Optional per-tenant **test event code** is stored so the
  owner can watch events arrive in Events Manager's *Test events* tab.
- TikTok Events API 2.0: `POST https://business-api.tiktok.com/open_api/v1.3/event/track/`, header `Access-Token`,
  body `{ event_source: "web", event_source_id: <pixel code>, data: [{ event, event_time, event_id, user: { email, phone, external_id, ttclid, ttp, ip, user_agent }, page: { url, referrer }, properties: { currency, value, contents, content_type } }] }`.
  A response with `code !== 0` is a failure even on HTTP 200.

## Data model

- `tracking_settings` — tenant_id unique; meta_pixel_id, meta_capi_token_cipher, meta_test_event_code,
  tiktok_pixel_id, tiktok_events_token_cipher, snap_pixel_id, ga4_measurement_id,
  purchase_trigger (`placed`|`completed`), updated_at. (No GTM container id — D15.)
- `tracking_event_outbox` — tenant_id, order_id, provider (`meta`|`tiktok`), event_name, event_id, payload jsonb
  (hashed identifiers and order values only), status (`queued`|`sent`|`failed` (retrying)|`skipped`|`abandoned`), attempts,
  next_attempt_at, last_error (never contains a token), created_at, sent_at; unique (tenant_id, provider, event_id).
- `order_attribution` — order_id unique, tenant_id, source, utm_* ×5, fbclid, ttclid, gclid, referrer,
  landing_path, first_seen_at, ad_consent, visitor_id (D16, any consent), and (consent only) client_ip, user_agent,
  fbp, ttp, event_source_url.

## Surfaces

- Dashboard → Settings → **Tracking** (owner): ids, two write-only token fields with "remove" boxes, test event
  code, purchase trigger.
- Storefront root layout (storefront surface only): consent notice and the "Cookie choices" link (D18), vendor
  loaders, event dispatcher, attribution capture and the visitor id (D16). Checkout sends attribution; the confirmation page sends the purchase once per order per browser.
- Orders list: a **Source** column and a source filter. Order detail: an **Attribution** card.

## Out of scope

Server relay for events other than purchase; Snap Conversions API and Google measurement protocol; per-market
consent relaxation; a CSP; Google Tag Manager containers (D15); attribution reporting beyond the list filter; offline-conversion upload.

## Environment

- `TRACKING_SECRET_KEY` — base64 of 32 random bytes (`openssl rand -base64 32`). Required to save or use the Meta
  and TikTok server tokens. Rotating it makes saved tokens unreadable (the relay records `secret_key_missing`);
  owners then re-enter them.
- `TRACKING_RELAY_DISABLED=1` — swap the Meta and TikTok providers for recording fakes (local development,
  end-to-end runs, any non-production deployment that must not reach a vendor).
- GitHub: repo variable `TRACKING_WORKER_URL` and secret `CRON_SECRET` for `tracking-worker.yml` (D8).
- All three are listed in `docs/references/environments.md`.
