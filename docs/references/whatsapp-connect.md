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
| `WHATSAPP_TOKEN_ENCRYPTION_KEY` | connect, sending | 32 random bytes, base64 or hex (`openssl rand -base64 32`). Encrypts each merchant's Meta token at rest. See "Rotating the encryption key" before changing it. |
| `WHATSAPP_TOKEN_ENCRYPTION_KEY_PREVIOUS` | key rotation only | The key being retired. Set it while rotating; remove it afterwards. |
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
2. The popup returns a one-time code and reports which business account and
   number the merchant picked. The server treats both as untrusted input.
3. `connectAccount` → `linkAccount`, in this order:
   1. the plan: the `whatsapp` feature, then the `whatsapp_numbers` quota;
   2. the provider exchanges the code and reads back, from Meta, the business
      accounts and numbers it covers. The popup's selection only chooses among
      those, so the number the merchant picked is linked, not the first one;
   3. a number another store already holds is refused, before anything is
      changed on Meta's side;
   4. the app is subscribed to the business account's webhooks;
   5. the row is inserted under a per-tenant lock with the quota re-counted,
      so two simultaneous links cannot both take the last slot.
4. The Meta token is encrypted into `whatsapp_account_secrets` (FORCE RLS).
   `whatsapp_accounts.token_ref` holds only `db://<account id>`.
5. The business account's template statuses are read from Meta.

Connect, disconnect and choosing the default number need `tenant:manage`
(owners). The page itself needs `fulfillment:manage`, so managers see what is
connected and can refresh template status but cannot change the setup.
Disconnecting stops routing and status messages at once, destroys the stored
token and frees the plan's number slot.

**Several numbers.** A second number on the same Meta business account can be
connected within the plan's quota. Coexistence signup reports only the business
account, not the number; the server then links the account's number that is not
connected yet, and refuses to guess when more than one is unconnected.

**Needs reconnecting.** When a number's token cannot be decrypted, is missing,
or is rejected by Meta (401), the number is flagged: the dashboard shows "Needs
reconnecting" instead of "Connected", the owner gets one in-app alert, and
queued messages wait without spending their retries. **Reconnect** runs the
signup again for that number and replaces its token in place.

**Rotating the encryption key.** Stored tokens carry the id of the key that
sealed them.

1. Set `WHATSAPP_TOKEN_ENCRYPTION_KEY_PREVIOUS` to the current key.
2. Set `WHATSAPP_TOKEN_ENCRYPTION_KEY` to the new key and deploy.
3. Each token is re-sealed under the new key the next time it is used. Remove
   the `_PREVIOUS` variable once every number has sent or received a message.

Replacing the key without step 1 makes every stored token unreadable; each
number is then flagged as needing reconnecting.

Not handled: registering a number that was **not** onboarded through
coexistence (`POST /<phone-number-id>/register`), and unsubscribing the app
from Meta's side on disconnect.

## Order-status messages

A message is queued when an order moves to `confirmed`, `ready` or
`out_for_delivery`, and only when all of these hold:

- **the customer opted in for that order** (see Consent below);
- the customer has not told the store to stop;
- the customer's phone is a valid mobile for the tenant's country;
- the tenant has a connected number. A tenant with none queues nothing.

The worker then decides per message, and records the reason for every skip:

| Situation | Result |
|---|---|
| The tenant's numbers were all disconnected | skipped, `account_unlinked` |
| The plan no longer includes WhatsApp | skipped, `feature_unavailable` |
| The customer has since said stop | skipped, `opted_out` |
| The order was cancelled, completed or has moved past this status | skipped, `stale` |
| The customer messaged one of the store's numbers in the last 24 hours | sent as free text, **from that number** |
| Outside 24 hours, the default number has an approved template for that status | sent as that template, **from the default number** |
| Outside 24 hours, no approved template | skipped, `template_required` |

A customer who ordered on the web and never messaged the store is always
"outside 24 hours", so those messages need approved templates.

### Consent

> **This is a default the owner should confirm** with whoever advises on Meta's
> messaging policy and local privacy law before going live.

Meta requires a customer's opt-in before a business messages them first. The
opt-in here is explicit and per order:

| Order placed | Opted in when |
|---|---|
| On the storefront | the customer ticks "Send me updates about this order on WhatsApp". The box is unchecked by default and is shown only when the store has a connected number. Stored as `orders.whatsapp_opt_in`. |
| In a WhatsApp chat | always, for that order |
| At the POS | never. The till records no customer phone and no consent, so POS orders get no proactive message. |

A customer can turn updates off by sending **stop** (also `unsubscribe`,
`إيقاف`, `ايقاف`, `توقف`, `إلغاء الاشتراك`) to any of the store's numbers. That
is recorded per store and phone in `whatsapp_opt_outs`, confirmed to them once,
and suppresses every later proactive message from that store, including for
orders they opt in to afterwards. **start** (`subscribe`, `ابدأ`, `اشتراك`)
turns them back on. The checkout strings live in one object,
`src/app/checkout/checkout-whatsapp.ts`.

### Which number sends

With one number there is nothing to choose. With several:

- a reply inside the 24-hour window leaves from the number the customer
  messaged. Conversations are kept per number;
- a template leaves from the store's **default** number, chosen in
  **Settings → WhatsApp → Make default**. Until one is chosen it is the oldest
  connected number. Template approval is checked for that number's own
  business account.

### Retries

The worker runs every five minutes, so the schedule is sized for that:

| | Attempts | Backoff | Keeps trying for |
|---|---|---|---|
| WhatsApp status | 20 | from 1 minute, doubling, capped at 2 hours | about 26 hours |
| Email outbox | 30 | from 1 minute, doubling, capped at 6 hours | about 5.3 days |

- A configuration problem does not spend an attempt: a missing or rejected
  `RESEND_API_KEY`, or a WhatsApp number that needs reconnecting. The message
  waits and is sent once the problem is fixed, unless it has by then waited
  longer than the whole horizon.
- When a WhatsApp status message runs out of attempts, the error is stored on
  the row, the failure is audited (`whatsapp.status_failed`), and the owner is
  alerted once per cause per day.

### Templates (issue #98)

Meta approves templates per WhatsApp business account, and only after Business
Verification. Create one **utility** template per status in each connected
account, named as the `WHATSAPP_TEMPLATE_*` variables say, with exactly two
body variables:

- `{{1}}` the order number
- `{{2}}` the store name

For example: `Your order #{{1}} from {{2}} is confirmed.`

Approval state reaches ServeOS three ways, and the worker sends a template only
while its status is `approved`:

- at link time, when the number's templates are read from Meta, so a template
  approved before connecting is picked up;
- from **Refresh** next to each number in Settings → WhatsApp;
- from Meta's `message_template_status_update` webhook. Subscribe the Meta
  app's webhook to that field alongside `messages`. Each event carries its own
  time; one that is older than what is stored is ignored, so a redelivered or
  out-of-order event cannot switch a template back off.

Meta bills template messages to the business account that sends them.

## What is proved, and against what

Automated tests cover every path above against `FakeWhatsAppProvider` and, for
the Graph calls, a stand-in for `fetch`. No test or script contacts Meta. Not
yet exercised against the real service: the signup popup and the selection it
reports, the code exchange, the webhook subscription call, the template list, a
template send, and the template webhook.

## Overlap with plan enforcement (#265)

The monthly message limit (`messages_per_month`) is **not** metered here. PR
#265 adds that to `src/server/whatsapp/runner.ts` and `status-worker.ts`, the
two files this work also changes, so whichever merges second has a conflict to
resolve in them.
