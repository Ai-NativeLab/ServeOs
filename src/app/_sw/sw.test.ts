import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

/**
 * public/sw.js is plain script, not a module, so it is exercised the way a
 * browser runs it: evaluated against a `self`, then driven through the events
 * it registered for.
 */
type Listener = (event: Record<string, unknown>) => void;
type Client = { url: string; focus: () => Promise<void>; navigate?: (url: string) => Promise<void> };

function loadWorker(clients: Client[] = []) {
  const listeners = new Map<string, Listener>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const self = {
    location: { origin: "https://roma.serveos.tech" },
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    skipWaiting: () => {},
    clients: {
      claim: async () => {},
      matchAll: async () => clients,
      openWindow: async (url: string) => { opened.push(url); },
    },
    registration: {
      showNotification: async (title: string, options: Record<string, unknown>) => { shown.push({ title, options }); },
    },
  };
  new Function("self", readFileSync("public/sw.js", "utf8"))(self);

  async function dispatch(type: string, event: Record<string, unknown>) {
    const pending: Promise<unknown>[] = [];
    listeners.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) });
    await Promise.all(pending);
  }
  return { listeners, shown, opened, dispatch };
}

const pushData = (payload: unknown) => ({ json: () => payload, text: () => JSON.stringify(payload) });

describe("service worker — push", () => {
  it("shows the order notification the server sent", async () => {
    const sw = loadWorker();
    await sw.dispatch("push", { data: pushData({ title: "New order #7", body: "Ahmed · Delivery · 230.00", url: "/dashboard/orders/abc", tag: "order-abc" }) });
    expect(sw.shown).toHaveLength(1);
    expect(sw.shown[0].title).toBe("New order #7");
    expect(sw.shown[0].options).toMatchObject({
      body: "Ahmed · Delivery · 230.00", tag: "order-abc", data: { url: "/dashboard/orders/abc" },
    });
  });

  it("still shows something when the payload is missing or unreadable", async () => {
    const sw = loadWorker();
    await sw.dispatch("push", { data: null });
    await sw.dispatch("push", { data: { json: () => { throw new Error("not json"); }, text: () => "garbage" } });
    expect(sw.shown).toHaveLength(2);
    expect(sw.shown[0].title).toBe("New order");
    expect(sw.shown[0].options).toMatchObject({ data: { url: "/dashboard/orders" } });
  });
});

describe("service worker — notification click", () => {
  const click = (url: unknown) => {
    let closed = false;
    return { event: { notification: { data: { url }, close: () => { closed = true; } } }, wasClosed: () => closed };
  };

  it("closes the notification and opens the order when no dashboard tab exists", async () => {
    const sw = loadWorker([]);
    const c = click("/dashboard/orders/abc");
    await sw.dispatch("notificationclick", c.event);
    expect(c.wasClosed()).toBe(true);
    expect(sw.opened).toEqual(["https://roma.serveos.tech/dashboard/orders/abc"]);
  });

  it("reuses an open dashboard tab instead of opening another", async () => {
    const calls: string[] = [];
    const tab: Client = {
      url: "https://roma.serveos.tech/dashboard/menu",
      focus: async () => { calls.push("focus"); },
      navigate: async (url) => { calls.push(`navigate:${url}`); },
    };
    const sw = loadWorker([{ url: "https://roma.serveos.tech/", focus: async () => { calls.push("storefront"); } }, tab]);
    await sw.dispatch("notificationclick", click("/dashboard/orders/abc").event);
    expect(calls).toEqual(["navigate:https://roma.serveos.tech/dashboard/orders/abc", "focus"]);
    expect(sw.opened).toEqual([]);
  });

  it("never follows a link that leaves the site", async () => {
    const sw = loadWorker([]);
    await sw.dispatch("notificationclick", click("https://evil.example/phish").event);
    expect(sw.opened).toEqual(["https://roma.serveos.tech/dashboard/orders"]);
  });
});

describe("service worker — existing behaviour", () => {
  it("still registers install, activate and a pass-through fetch", () => {
    const sw = loadWorker();
    expect([...sw.listeners.keys()].sort()).toEqual(["activate", "fetch", "install", "notificationclick", "push"]);
  });
});
