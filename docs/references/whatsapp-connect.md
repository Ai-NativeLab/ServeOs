# WhatsApp: connecting numbers and order-status messages

How a merchant connects a WhatsApp number, how order-status messages are sent,
and what the deployment needs for either to work. Design:
[whatsapp-ordering-design](../superpowers/specs/2026-07-28-whatsapp-ordering-design.md).
Code: `src/server/whatsapp/`.

## What must be configured

### Vercel environment variables

| Variable | Needed for | Notes |
|---|---|---|
| `WHATSAPP_APP_ID` | connect | The Meta app id. Public: it is sent to the browser. |
| `WHATSAPP_APP_SECRET` | connect, webhooks | Exchanges the signup code and verifies `x-hub-signature-256`. Server only. |
| `WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID` | connect | The app's Embedded Signup configuration id. Public. |
| `WHATSAPP_TOKEN_ENCRYPTION_KEY` | connect, sending | 32 random bytes, base64 or hex (`openssl rand -base64 32`). Encrypts each merchant's Meta token at rest. Changing it invalidates every stored token: merchants would have to reconnect. |
| `WHATSAPP_VERIFY_TOKEN` | webhooks | Meta's webhook subscription handshake. |
| `CRON_SECRET` | worker | Bearer token for `/api/notifications/worker` (already used by the fiscal worker). |
| `WHATSAPP_TEMPLATE_ORDER_CONFIRMED` | optional | Template name for "confirmed". Default `order_confirmed`. |
| `WHATSAPP_TEMPLATE_ORDER_READY` | optional | Default `order_ready`. |
| `WHATSAPP_TEMPLATE_ORDER_OUT_FOR_DELIVERY` | optional | Default `order_out_for_delivery`. |
| `WHATSAPP_TEMPLATE_LANGUAGE` | optional | Template language code. Default `en`. A bare language also matches a regional variant (`en` matches `en_US`). |

While any of the first four is missing, **Dashboard → Settings → WhatsApp** says
connecting is not available yet and shows no button. Nothing fails.

### GitHub repository settings

| Kind | Name | Value |
|---|---|---|
| Variable | `NOTIFICATIONS_WORKER_URL` | `https://<production host>/api/notifications/worker` |
| Secret | `CRON_SECRET` | The same value as the production Vercel variable (already set if the fiscal worker runs). |

`.github/workflows/notifications-worker.yml` calls the route every five minutes
and is its **only** trigger: the daily Vercel cron entry for this route is gone.
A run **fails** when either setting is missing, because that means no email and
no WhatsApp status message is leaving at all. GitHub schedules are best effort:
five minutes is the shortest interval it accepts, runs can start several minutes
late under load, and GitHub disables schedules in a repository with no activity
for 60 days.

## Connecting a number

1. An owner opens **Settings → WhatsApp** and clicks **Connect WhatsApp number**.
   Meta's Embedded Signup popup opens in coexistence mode, so the merchant keeps
   using the WhatsApp Business app on the same number.
2. The popup returns a one-time code. That code is the only thing the server
   accepts from the browser.
3. `connectAccount` → `linkAccount` checks the plan (the `whatsapp` feature, then
   the `whatsapp_numbers` quota), then the provider exchanges the code, reads the
   business account and phone number back from Meta, and subscribes the app to
   that account's webhooks.
4. The Meta token is encrypted into `whatsapp_account_secrets` (FORCE RLS).
   `whatsapp_accounts.token_ref` holds only `db://<account id>`.

Connect and disconnect need `tenant:manage` (owners). The page itself needs
`fulfillment:manage`, so managers see what is connected but cannot change it.
Disconnecting stops routing and status messages at once, destroys the stored
token and frees the plan's number slot.

Not handled: registering a number that was **not** onboarded through
coexistence (`POST /<phone-number-id>/register`), choosing between several
numbers on one business account (the first is linked), and unsubscribing the
app from Meta's side on disconnect.

## Order-status messages

A message is queued when an order moves to `confirmed`, `ready` or
`out_for_delivery`, for an order from **any** channel, when:

- the customer's phone is a valid mobile for the tenant's country (this drops
  the POS walk-in placeholder), and
- the tenant has a connected number. A tenant with none queues nothing.

There is no per-customer opt-out to consult: the schema has no consent flag.
These are updates about the customer's own order, never marketing.

The worker then decides per message:

| Situation | Result |
|---|---|
| The tenant's number was disconnected | skipped, `account_unlinked` |
| The plan no longer includes WhatsApp | skipped, `feature_unavailable` |
| The customer messaged the number in the last 24 hours | sent as free text |
| Outside 24 hours, an approved template exists for that status | sent as that template |
| Outside 24 hours, no approved template | skipped, `template_required` |

A customer who ordered on the web and never messaged the number is always
"outside 24 hours", so those messages need approved templates.

### Templates (issue #98)

Meta approves templates per WhatsApp business account, and only after Business
Verification. Create one **utility** template per status in each connected
account, named as the `WHATSAPP_TEMPLATE_*` variables say, with exactly two
body variables:

- `{{1}}` the order number
- `{{2}}` the store name

For example: `Your order #{{1}} from {{2}} is confirmed.`

Approval state is not configured by hand. Subscribe the Meta app's webhook to
the `message_template_status_update` field (alongside `messages`); each event
updates `whatsapp_templates` for the account, and the worker sends a template
only while its status is `approved`. Meta bills template messages to the
business account that sends them.

## What is proved, and against what

Automated tests cover every path above against `FakeWhatsAppProvider` and, for
the Graph calls, a stand-in for `fetch`. No test or script contacts Meta. Not
yet exercised against the real service: the signup popup, the code exchange,
the webhook subscription call, a template send, and the template webhook.
