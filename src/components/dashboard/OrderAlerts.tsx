"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { BellRing, BellOff } from "lucide-react";
import { toast } from "sonner";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import type { TenantEventType, TenantRealtimeConfig } from "@/lib/realtime";
import { useTenantEvents } from "@/lib/realtime-client";
import { createChime, type Chime } from "@/lib/alert-sound";
import {
  alertNotification, alertPollMs, initialAlertState, nextAlertState, subscribedWithKey, urlBase64ToUint8Array,
  type AlertFeed, type AlertNotification, type AlertOrder, type AlertState,
} from "@/lib/order-alerts";
import {
  pushStatusAction, setOrderAlertsEnabledAction, subscribePushAction, unsubscribePushAction,
} from "@/app/dashboard/order-alerts-actions";

const ORDER_EVENTS: TenantEventType[] = ["orders.changed"];
/** A burst (a till's offline queue landing) must not bury the screen. */
const MAX_ANNOUNCED = 3;

type Permission = "unsupported" | "default" | "granted" | "denied";
type PushState = "unsupported" | "off" | "on";

function readPermission(): Permission {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

/** Through the service worker when there is one — the only way that works on
 *  Android, and it shares the push notification's tag so the two never stack. */
async function showBrowserNotification(n: AlertNotification): Promise<void> {
  if (readPermission() !== "granted") return;
  try {
    const registration = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
    if (registration) {
      await registration.showNotification(n.title, { body: n.body, tag: n.tag, data: { url: n.url }, icon: "/icons/icon-192.png" });
      return;
    }
    const shown = new Notification(n.title, { body: n.body, tag: n.tag, icon: "/icons/icon-192.png" });
    shown.onclick = () => {
      window.focus();
      window.location.assign(n.url);
      shown.close();
    };
  } catch { /* the sound and the toast have already said it */ }
}

/**
 * Subscribes this browser under `publicKey` and registers the result for the
 * signed-in user. A subscription left over from an earlier VAPID key blocks a
 * new one (and could never work again), so it is retired first — in the
 * browser and on the server. Needs notification permission to be granted
 * already; it never prompts.
 */
async function subscribeDevice(publicKey: string): Promise<{ error?: string }> {
  await navigator.serviceWorker.register("/sw.js");
  const registration = await navigator.serviceWorker.ready;
  const existing = await registration.pushManager.getSubscription();
  if (existing && !subscribedWithKey(existing.options?.applicationServerKey, publicKey)) {
    await unsubscribePushAction(existing.endpoint).catch(() => {});
    await existing.unsubscribe();
  }
  const options = { userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) };
  let subscription: PushSubscription;
  try {
    subscription = await registration.pushManager.subscribe(options);
  } catch {
    // A browser that hides the old key still refuses a second subscription.
    const stale = await registration.pushManager.getSubscription();
    if (stale) {
      await unsubscribePushAction(stale.endpoint).catch(() => {});
      await stale.unsubscribe();
    }
    subscription = await registration.pushManager.subscribe(options);
  }
  const json = subscription.toJSON();
  const result = await subscribePushAction({
    endpoint: json.endpoint ?? "",
    keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
    applicationServerKey: publicKey,
  });
  if (result?.error) {
    await subscription.unsubscribe();
    return { error: result.error };
  }
  return {};
}

/**
 * New-order alerts for the whole dashboard. Mounted in the shell's top bar, so
 * it is alive on every page: it listens on the tenant's realtime channel, polls
 * as the fallback, and announces each new online order once — a chime, a toast,
 * and a browser notification when the user has allowed them.
 *
 * Nothing here asks for a browser permission on load. The permission prompt
 * and the push subscription both start from a click in the menu.
 *
 * The switch is one switch: off stops the sound, the notification and web
 * push to this user's devices (the server skips them at send time).
 */
export function OrderAlerts({ enabled, realtime, pushPublicKey }: {
  /** The signed-in user's own switch (users.order_alerts_enabled).
   *  Off silences everything for this user: sound, notification AND push. */
  enabled: boolean;
  realtime: TenantRealtimeConfig | null;
  /** VAPID public key, or null when web push is not configured. */
  pushPublicKey: string | null;
}) {
  const router = useRouter();
  const [on, setOn] = useState(enabled);
  const [permission, setPermission] = useState<Permission>("default");
  const [push, setPush] = useState<PushState>("off");
  const [busy, setBusy] = useState(false);

  const chime = useRef<Chime | null>(null);
  const state = useRef<AlertState>(initialAlertState);
  const inFlight = useRef(false);
  const again = useRef(false);

  // Browser capabilities are only knowable after mount.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPermission(readPermission());
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      setPush("unsupported");
      return;
    }
    if (!pushPublicKey) return; // push not configured: nothing to reconcile
    let cancelled = false;
    // "On" needs BOTH halves to agree. The browser keeps its PushSubscription
    // across sign-outs and across tenants (every tenant's dashboard shares
    // this origin), so its word alone would show push as on for a user who
    // never enabled it. The server confirms the row is this user's in this
    // tenant — and releases a row someone else left on this device.
    void (async () => {
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        let mine = subscription ? await pushStatusAction(subscription.endpoint) : false;
        // The VAPID keys were rotated since this browser subscribed: its
        // subscription can never deliver again. The user had push on and has
        // already granted permission, so re-subscribe under the current key
        // here, with no prompt — this is how a deliberate rotation heals.
        if (mine && subscription && !subscribedWithKey(subscription.options?.applicationServerKey, pushPublicKey)) {
          mine = readPermission() === "granted" && !(await subscribeDevice(pushPublicKey)).error;
        }
        if (!cancelled) setPush(mine ? "on" : "off");
      } catch {
        if (!cancelled) setPush("off");
      }
    })();
    return () => { cancelled = true; };
  }, [pushPublicKey]);

  // Audio stays locked until the user touches the page; the first touch of
  // anything unlocks it, so the chime works without a dedicated button.
  useEffect(() => {
    chime.current = createChime();
    const unlock = () => void chime.current?.unlock();
    window.addEventListener("pointerdown", unlock, { once: true });
    window.addEventListener("keydown", unlock, { once: true });
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, []);

  const announce = useCallback((fresh: AlertOrder[]) => {
    void chime.current?.play();
    for (const order of fresh.slice(0, MAX_ANNOUNCED)) {
      const n = alertNotification(order);
      toast(n.title, { description: n.body, action: { label: "View", onClick: () => router.push(n.url) } });
      void showBrowserNotification(n);
    }
    if (fresh.length > MAX_ANNOUNCED) {
      toast(`${fresh.length - MAX_ANNOUNCED} more new orders`, {
        action: { label: "View", onClick: () => router.push("/dashboard/orders") },
      });
    }
    // The pending badge in this same top bar is server-rendered.
    router.refresh();
  }, [router]);

  // The broadcast carries ids only; what is new is decided from the feed, which
  // authenticates the session and applies the tenant's RLS.
  const check = useCallback(async () => {
    if (inFlight.current) {
      again.current = true;
      return;
    }
    inFlight.current = true;
    try {
      do {
        again.current = false;
        const since = state.current.cursor;
        const res = await fetch(
          `/api/dashboard/order-alerts${since ? `?since=${encodeURIComponent(since)}` : ""}`,
          { cache: "no-store" },
        );
        // A lapsed session answers with a redirect to an HTML page, not JSON.
        if (!res.ok || !res.headers.get("content-type")?.includes("application/json")) break;
        const next = nextAlertState(state.current, (await res.json()) as AlertFeed);
        state.current = next.state;
        if (next.fresh.length > 0) announce(next.fresh);
      } while (again.current);
    } catch { /* keep polling */ } finally {
      inFlight.current = false;
    }
  }, [announce]);

  const live = useTenantEvents(realtime, ORDER_EVENTS, check, on);

  useEffect(() => {
    if (!on) return;
    // The first call is the baseline; nothing is announced from it.
    void check();
    const id = setInterval(() => void check(), alertPollMs(live));
    return () => clearInterval(id);
  }, [on, live, check]);

  async function toggle() {
    const next = !on;
    setOn(next);
    if (!next) state.current = initialAlertState; // re-baseline when switched back on
    try {
      await setOrderAlertsEnabledAction(next);
    } catch {
      setOn(!next);
      toast.error("Could not save your alert setting. Please try again.");
    }
  }

  /** Only ever called from a click — browsers ignore (and penalise) a
   *  permission prompt that was not started by the user. */
  async function askPermission(): Promise<Permission> {
    if (typeof Notification === "undefined") return "unsupported";
    const result = await Notification.requestPermission();
    setPermission(result);
    if (result === "denied") toast.error("Notifications are blocked for this site. Allow them in your browser's site settings.");
    return result;
  }

  async function subscribe() {
    if (!pushPublicKey) return;
    setBusy(true);
    try {
      if ((await askPermission()) !== "granted") return;
      const result = await subscribeDevice(pushPublicKey);
      if (result.error) {
        toast.error(result.error);
        return;
      }
      setPush("on");
      toast.success("This device will be notified of new orders, even with the dashboard closed, until you sign out of it.");
    } catch {
      toast.error("Could not enable push notifications on this device.");
    } finally {
      setBusy(false);
    }
  }

  async function unsubscribe() {
    setBusy(true);
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        await subscription.unsubscribe();
        await unsubscribePushAction(subscription.endpoint);
      }
      setPush("off");
      toast.success("Push notifications turned off for this device.");
    } catch {
      toast.error("Could not turn off push notifications. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function testSound() {
    await chime.current?.unlock();
    if (!(await chime.current?.play())) toast.error("This browser could not play the alert sound.");
  }

  // Selecting an item closes the menu by default; preventDefault keeps it open
  // so the result of the click is visible where it was made.
  const onToggle = (e: Event) => { e.preventDefault(); void toggle(); };
  const onTestSound = (e: Event) => { e.preventDefault(); void testSound(); };
  const onAskPermission = (e: Event) => { e.preventDefault(); void askPermission(); };
  const onPush = (e: Event) => { e.preventDefault(); void (push === "on" ? unsubscribe() : subscribe()); };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={on ? "New-order alerts: on" : "New-order alerts: off"}>
          {on ? <BellRing className="size-5" /> : <BellOff className="size-5 text-muted-foreground" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel className="font-normal">
          <div className="text-sm font-medium">New-order alerts</div>
          <div className="text-xs text-muted-foreground">
            {on
              ? "A sound and a notification on every new online order."
              : "Off — no sound, no notification and no push to your devices."}
          </div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onToggle}>
          {on ? "Turn all my alerts off" : "Turn my alerts on"}
        </DropdownMenuItem>
        {on && <DropdownMenuItem onSelect={onTestSound}>Play test sound</DropdownMenuItem>}
        {on && permission === "default" && (
          <DropdownMenuItem onSelect={onAskPermission}>Allow browser notifications</DropdownMenuItem>
        )}
        {on && permission === "denied" && (
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            Browser notifications are blocked for this site. Allow them in your browser&apos;s site settings.
          </DropdownMenuLabel>
        )}
        {on && pushPublicKey && push !== "unsupported" && permission !== "denied" && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={busy} onSelect={onPush}>
              {push === "on" ? "Stop push on this device" : "Notify this device when the dashboard is closed"}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
