// Minimal install/activate SW so the storefront is installable as a PWA.
// Full offline caching lands in the Ordering sub-project.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {
  // Pass-through for now; no caching yet.
});

// --- New-order web push (docs/references/order-alerts.md) -------------------
// The server sends { title, body, url, tag } (orderPlacedMessage). A push MUST
// end in a visible notification — browsers revoke the subscription of a worker
// that swallows them — so an unreadable payload still shows a generic one.
const ORDERS_URL = "/dashboard/orders";

function readPush(event) {
  try {
    const data = event.data ? event.data.json() : null;
    if (data && typeof data === "object") return data;
  } catch {
    /* fall through to the generic notification */
  }
  return {};
}

self.addEventListener("push", (event) => {
  const data = readPush(event);
  const title = typeof data.title === "string" && data.title ? data.title : "New order";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: typeof data.body === "string" ? data.body : "",
      // One notification per order: a repeat replaces, never stacks.
      tag: typeof data.tag === "string" && data.tag ? data.tag : "new-order",
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      data: { url: typeof data.url === "string" && data.url ? data.url : ORDERS_URL },
    }),
  );
});

// Only ever navigate within this origin, whatever the payload said.
function targetUrl(raw) {
  try {
    const url = new URL(typeof raw === "string" ? raw : ORDERS_URL, self.location.origin);
    if (url.origin === self.location.origin) return url.href;
  } catch {
    /* fall through */
  }
  return new URL(ORDERS_URL, self.location.origin).href;
}

// The tab worth focusing: the orders list, or this very order. Exact paths on
// purpose — a tab on any other page (a half-edited product, another order being
// worked) is left exactly where it is, and is NEVER navigated from here.
function showsOrder(client, url) {
  try {
    const at = new URL(client.url);
    const target = new URL(url);
    if (at.origin !== target.origin) return false;
    const path = at.pathname.replace(/\/+$/, "");
    return path === ORDERS_URL || path === target.pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = targetUrl(event.notification.data && event.notification.data.url);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      const open = clients.find((c) => showsOrder(c, url));
      return open ? open.focus() : self.clients.openWindow(url);
    }),
  );
});
