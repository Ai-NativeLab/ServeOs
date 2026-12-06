# New-order alerts — setup & operations

How a merchant hears about a new **online** order (storefront or WhatsApp).
POS sales never alert: the person ringing the sale up is the person who would
be told.

| Alert | Reaches | Latency | Depends on |
|---|---|---|---|
| Dashboard sound + toast + browser notification | any dashboard page left open | ~1s on realtime, ≤ 8s on the poll | nothing — works with realtime off |
| Web push | a subscribed device, dashboard closed | seconds | VAPID keys (below) |
| POS chime | the till's online-orders queue screen | ~1s on realtime, ≤ 8s on the poll | nothing |
| In-app notification feed | owner + managers | immediate | nothing |
| Email (**off by default**) | owner + managers | **with the daily batch** | the outbox worker, the tenant's opt-in |

**Email is opt-in per tenant.** It rides the existing outbox, whose worker runs
once a day (`vercel.json`) and drains 20 rows per tenant, oldest first. Order
emails on by default would fill that budget on a busy storefront and starve the
emails that have no other channel — supplier purchase orders, tax-submission
failures. A tenant that switches it on is told, in the setting's own copy, that
the email arrives with the daily batch.

Nothing else in the table waits for that worker. The push is sent by the
request that placed the order, after its transaction commits **and after the
response has gone out** (below).

## Environment variables (web push)

| Variable | Where | Purpose |
|---|---|---|
| `VAPID_PUBLIC_KEY` | server | URL-safe base64 public key. Also handed to browsers by the dashboard layout, so no `NEXT_PUBLIC_` copy is needed |
| `VAPID_PRIVATE_KEY` | server | URL-safe base64 private key — signs every push. Never leaves the server |
| `VAPID_SUBJECT` | server, optional | `mailto:` address or https URL the push service may contact. Falls back to `https://$ROOT_DOMAIN` |

Generate a pair once per environment:

```bash
npx web-push generate-vapid-keys
```

**With the keys absent, push is simply off**: the layout hands the browser no
key, the "notify this device" control is not rendered, `placeOrder` sends
nothing and does not touch `push_subscriptions`. Every other alert in the table
keeps working. Tests never need the keys — sending goes through the
`PushProvider` interface (`src/server/order-alerts/provider.ts`) and tests use
`FakePushProvider`.

### What the push service answers, and what we do

| Status | Meaning | Action |
|---|---|---|
| 404, 410 | the browser's subscription no longer exists | the row is deleted |
| 401, 403 | **our VAPID credentials were rejected** | **nothing is deleted**; one error is logged; no further sends are started in that fan-out |
| anything else (5xx, timeout) | transient | row kept, failure logged as `[order-alerts] push send failed` |

401/403 never deletes because a mis-deployed `VAPID_PRIVATE_KEY` makes every
device answer that way: deleting on it would wipe every subscription on the
next order. Instead the log says what is wrong —

```
[order-alerts] VAPID credentials rejected by the push service (403). No subscription was removed and the rest of this fan-out was skipped. Check that VAPID_PRIVATE_KEY matches VAPID_PUBLIC_KEY, and VAPID_SUBJECT.
```

— and fixing the variable restores push with no action from staff. Logs carry
the tenant, order, push-service **host** and status; the full endpoint is never
logged, because it is a capability.

### Rotating the keys deliberately

A subscription only ever works with the public key it was created under, so a
rotation means **every device must subscribe again**. Nothing is wiped:

- Each row records the key it subscribed with (`application_server_key`). After
  a rotation, rows carrying the old key are **skipped** at send time — not
  tried, not deleted — so they cannot be mistaken for a credentials failure
  and cannot hold up devices that have already moved to the new key.
- **Reconcile-on-load re-subscribes them.** When the dashboard is next opened
  on such a device, the bell sees that the browser's subscription was made with
  a different application server key, retires it, and subscribes again under
  the current key — silently, since notification permission was already
  granted. The user does nothing.
- A device that is never reopened simply stays quiet until its session ends,
  at which point its row is removed like any other (below).

## How it fits together

- **`placeOrder`** (`src/server/ordering/service.ts`), for `web` and `whatsapp`
  channels: inside the order's transaction it calls `notify()` with type
  `order_placed` (in-app row for owner and manager, plus the outbox email when
  the tenant has opted in). After commit it publishes `orders.changed` as
  before, then hands `sendOrderPlacedPush` to `afterResponse()`.
- **After the response.** `src/server/runtime/after-response.ts` wraps Next's
  `after()` (`next/server`): the shopper's checkout response is sent first, and
  the platform keeps the invocation alive while the fan-out runs — capped at 3s
  in total, 2.5s per device. Outside a request (tests, scripts) there is no
  response to wait for and the task runs inline.
- **`src/server/order-alerts/`** owns `push_subscriptions`, the subscribe /
  unsubscribe / sign-out / reconcile services, the push fan-out, and the
  dashboard's new-order feed.
- **Dashboard** — `src/components/dashboard/OrderAlerts.tsx`, mounted in the
  top bar by the dashboard layout, so it is alive on every page. It listens for
  `orders.changed`, polls `GET /api/dashboard/order-alerts` as the fallback
  (8s; 60s while the channel is joined), and decides what is new from that
  feed — never from the broadcast payload.
- **Service worker** — `public/sw.js` handles `push` (shows the notification)
  and `notificationclick`: it focuses a tab already on the orders list or on
  that order, otherwise opens a new window. It never navigates an existing tab.
- **POS** — `apps/pos/src/screens/OrdersQueue.tsx` chimes when an online order
  first appears in the queue, with a mute button remembered per till.

## What a push says

Order number, fulfilment type and total — `New order #12` / `Delivery · 230.00`.
**No customer name, phone or address**: a push crosses a third party's service
and shows on a locked screen. The dashboard's own browser notification uses the
same words and the same tag, so the two collapse into one.

## Who gets what

- In-app feed and (opt-in) email: `owner` and `manager`.
- Web push: every **subscribed device** whose user, **at send time**, is
  active in that tenant, holds `orders:manage`, has not switched their alerts
  off, **and whose sign-in on that device is still live** — the session it was
  subscribed under must still exist and be unexpired. A subscription whose user
  no longer qualifies, or whose session has ended, is **deleted** by the next
  order, not merely skipped.
- Dashboard sound/notification: any signed-in user with `orders:manage`.
- **The bell's switch is one switch** (`users.order_alerts_enabled`): off stops
  the sound, the notification and push to all of that user's devices. Their
  subscriptions are kept, so switching back on needs no re-subscribe.
- Email on/off for the whole tenant: Settings → Order alerts
  (`fulfillment:manage`), stored as `orderEmailAlerts` in tenant settings,
  default **off**.

## A subscription belongs to one browser, one user, one session

Every tenant's dashboard is served from the same origin, so a browser has
exactly **one** push endpoint whoever is signed in. Four rules keep one
tenant's orders from reaching another's staff on a shared or re-used browser:

1. **The endpoint is unique across all tenants** (`push_subscriptions_endpoint`).
   Subscribing takes the row over from whoever held it — another user, or
   another tenant.
2. **Sign-out deletes it.** `signOutAction` removes the subscriptions registered
   under the session being ended (matched on a SHA-256 of the session token;
   the token itself is never stored here). It needs nothing from the browser.
3. **The dashboard reconciles on load.** The browser keeps its own
   `PushSubscription` across sign-outs, so its word is not trusted: the bell
   shows push as on only when the server's row for that endpoint belongs to the
   signed-in user in the signed-in tenant. A row left by anyone else is
   released there and then.
4. **Eligibility is re-checked on every send** (above), including the session:
   a sign-in that expired without a sign-out stops receiving push at the next
   order, and its row is deleted. If the same user signs in again before any
   order arrives, opening the dashboard rebinds the device to the new session;
   otherwise — and for anyone else — the bell shows push as off (rule 3).

A user is capped at 10 devices; an eleventh retires the one subscribed longest
ago.

### The one cross-tenant reach, and why it is safe

Rules 1 and 3 must touch a row in a tenant the caller is not in, which the
standard isolation policy hides. Rather than make the table control-plane (no
RLS) or add a role that bypasses RLS, the table's policy (`drizzle/0057`) has a
second, narrow clause:

```sql
USING      (tenant_id = <app.tenant_id> OR endpoint = <app.push_endpoint>)
WITH CHECK (tenant_id = <app.tenant_id>)
```

A transaction that sets `app.push_endpoint` (transaction-local, set only by
`presentEndpoint()` in the service) can see and delete, or take over, the
**one** row with exactly that endpoint. The endpoint is a long unguessable URL
known only to the browser it belongs to and to us, so presenting it is proof of
holding the device. `WITH CHECK` still pins every written row to the caller's
own tenant: holding an endpoint lets you move its row *into your tenant* or
remove it, never read or write anything else in the other tenant. Covered by
`src/server/order-alerts/rls.test.ts`.

## Browser permission

The dashboard never asks for notification permission on load. The prompt is
raised only from a click in the bell menu ("Allow browser notifications" or
"Notify this device when the dashboard is closed"). The chime needs no
permission, but browsers keep audio locked until the first interaction with the
page — a dashboard tab that has been reloaded and never touched stays silent
until someone clicks in it; the toast and the browser notification still fire.

## Verifying it works

1. Dashboard open on any page other than Orders (say, Menu); click anywhere
   once. Place a storefront order from another browser. Within ten seconds: a
   chime, a toast, and — if notifications were allowed — a browser notification.
2. Bell menu → "Notify this device when the dashboard is closed". Close every
   dashboard tab. Place an order. The OS shows "New order #N"; clicking it opens
   that order.
3. Sign out, sign in as a user of a **different tenant** in the same browser:
   the bell shows push as off, and an order in the first tenant produces no
   notification.
4. POS on the Orders screen; place a storefront order. The till chimes. Press
   the sound button to mute and place another: silence, the row still appears.

## Operating notes

- **One realtime socket per tab.** The shell listener and the open page share
  one connection through `src/lib/realtime-hub.ts`; the connection budget in
  `realtime.md` is unchanged by this feature. A subscriber that throws is
  isolated and logged; the others still hear the event.
- **A hidden tab on the poll alone can be late.** Browsers throttle timers in
  background tabs (Chrome down to about once a minute after five minutes
  hidden). Realtime messages are not timers and still arrive promptly, so with
  realtime configured a background tab alerts in about a second; with realtime
  off, a long-hidden tab may take up to a minute. Web push is the alert that
  does not depend on a tab at all.
- **Several tabs alert several times.** Each open dashboard tab runs its own
  listener. The browser notification is tagged per order, so those collapse to
  one; the chime plays once per tab.
- **Push lasts as long as the sign-in.** Sessions last 30 days; when one
  expires, or is ended any other way, the device stops receiving push at the
  next order and must be re-enabled from the bell after signing in again.
- **The session check hashes, it does not store.** The table keeps a SHA-256 of
  the session token; each send matches it against that user's own sessions.
