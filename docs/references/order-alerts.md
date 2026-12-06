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
| Email | owner + managers | **whenever the outbox worker next runs** | the outbox worker, the tenant's toggle |

The email is the slow one by design: it rides the existing outbox, and the
worker's schedule lives in `vercel.json`. Nothing else in this table waits for
that worker — the push is sent by the request that placed the order, straight
after its transaction commits.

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

Rotating the key pair invalidates every existing subscription: the push
service rejects them, and each one is deleted the first time an order tries to
reach it. Staff re-enable push from the bell menu.

## How it fits together

- **`placeOrder`** (`src/server/ordering/service.ts`), for `web` and `whatsapp`
  channels: inside the order's transaction it calls `notify()` with type
  `order_placed` (in-app row for owner and manager, plus the outbox email when
  the tenant's toggle is on). After commit it publishes `orders.changed` as
  before, then calls `sendOrderPlacedPush`.
- **`src/server/order-alerts/`** owns `push_subscriptions` (tenant-scoped, RLS,
  one row per staff user per browser), the subscribe/unsubscribe services, the
  push fan-out, and the dashboard's new-order feed.
- **Dashboard** — `src/components/dashboard/OrderAlerts.tsx`, mounted in the
  top bar by the dashboard layout, so it is alive on every page. It listens for
  `orders.changed`, polls `GET /api/dashboard/order-alerts` as the fallback
  (8s; 60s while the channel is joined), and decides what is new from that
  feed — never from the broadcast payload.
- **Service worker** — `public/sw.js` handles `push` (shows the notification)
  and `notificationclick` (focuses an open dashboard tab or opens the order).
- **POS** — `apps/pos/src/screens/OrdersQueue.tsx` chimes when an online order
  first appears in the queue, with a mute button remembered per till.

## Who gets what

- In-app feed and email: `owner` and `manager`.
- Web push: every **subscribed device** of an active user whose role includes
  `orders:manage`. Subscribing is a per-device opt-in from the bell menu.
- Dashboard sound/notification: any signed-in user with `orders:manage`, unless
  they have turned their own switch off (`users.order_alerts_enabled`).
- Email on/off for the whole tenant: Settings → Order alerts
  (`fulfillment:manage`), stored as `orderEmailAlerts` in tenant settings,
  default on.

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
3. POS on the Orders screen; place a storefront order. The till chimes. Press
   the sound button to mute and place another: silence, the row still appears.

## Operating notes

- **One realtime socket per tab.** The shell listener and the open page share
  one connection through `src/lib/realtime-hub.ts`; the connection budget in
  `realtime.md` is unchanged by this feature.
- **A hidden tab on the poll alone can be late.** Browsers throttle timers in
  background tabs (Chrome down to about once a minute after five minutes
  hidden). Realtime messages are not timers and still arrive promptly, so with
  realtime configured a background tab alerts in about a second; with realtime
  off, a long-hidden tab may take up to a minute. Web push is the alert that
  does not depend on a tab at all.
- **Several tabs alert several times.** Each open dashboard tab runs its own
  listener. The browser notification is tagged per order, so those collapse to
  one; the chime plays once per tab.
- **Push outlives the session.** A device stays subscribed after sign-out
  until someone turns push off from the bell menu on that device, or the
  browser's permission is revoked. Turn it off before handing a device on.
- **Push cost on checkout.** The fan-out is awaited by the placing request,
  capped at 3s in total, and never fails the order.
