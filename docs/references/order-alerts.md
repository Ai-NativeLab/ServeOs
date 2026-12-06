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

### Rotating the keys — and what a wrong key looks like

A subscription is tied to the public key it was created with. After a rotation
the push service answers **401 or 403** for every older subscription (not
404/410 — those mean the browser itself dropped the subscription). All four
statuses are treated as "this subscription is dead": the row is deleted the
first time an order tries to reach it, and staff re-enable push from the bell
menu. Each 401/403 removal is logged:

```
[order-alerts] push service refused our credentials for a subscription; it was removed. …
```

**A mis-set key is indistinguishable from a rotation.** If `VAPID_PRIVATE_KEY`
does not match `VAPID_PUBLIC_KEY`, every device answers 401/403 and every
subscription is removed on the next order. Verify a new pair on one device
before rolling it out, and treat that log line appearing for every device at
once as a configuration alarm, not as housekeeping.

Other failures (5xx, timeouts) keep the subscription and are logged as
`[order-alerts] push send failed` with the tenant, order, push-service **host**
and status. The full endpoint is never logged — it is a capability.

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
- Web push: every **subscribed device** of a user who, **at send time**, is
  active in that tenant, holds `orders:manage`, and has not switched their
  alerts off. A subscription whose user is no longer active or no longer holds
  the permission is **deleted** by the next order, not merely skipped.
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
4. **Eligibility is re-checked on every send** (above).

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
- **A session that expires without a sign-out keeps its push** until someone
  next opens the dashboard in that browser (rule 3) or the user stops
  qualifying (rule 4). That is deliberate — push exists for the hours the
  dashboard is closed — but it means "sign out" is the way to hand a device on.
