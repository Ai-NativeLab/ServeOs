import { describe, it, expect, vi, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users, roles, userRoles, sessions } from "@/server/auth/schema";
import { createSession } from "@/server/auth/session";
import { auditEvents } from "@/server/audit/schema";
import { pushSubscriptions } from "./schema";
import { FakePushProvider, PushSubscriptionGoneError, PushCredentialsRejectedError } from "./provider";
import {
  savePushSubscription, removePushSubscription, removePushSubscriptionsForSession, reconcilePushSubscription,
  sendOrderPlacedPush, setOrderAlertsEnabled, orderPlacedMessage, InvalidPushSubscriptionError,
  MAX_SUBSCRIPTIONS_PER_USER, type PushSubscriptionInput, type DeviceContext,
} from "./service";

/** Subscribes a device the way the dashboard does: under a live session. A
 *  subscription only receives while that session exists and is unexpired. */
async function subscribe(tenantId: string, userId: string, input: PushSubscriptionInput, device: DeviceContext = {}) {
  const sessionToken = device.sessionToken ?? (await createSession(userId));
  await savePushSubscription(tenantId, userId, input, { ...device, sessionToken });
  return sessionToken;
}

type Role = "owner" | "manager" | "staff" | "pharmacist";

async function seed(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  const roleId = async (roleKey: string) => {
    const [r] = await db.insert(roles).values({ tenantId: t.id, key: roleKey, name: roleKey })
      .onConflictDoNothing().returning();
    return r?.id ?? (await withTenant(t.id, (tx) => tx.select().from(roles))).find((x) => x.key === roleKey)!.id;
  };
  const mkUser = async (name: string, roleKey: Role | null, status = "active") => {
    const [u] = await db.insert(users).values({ tenantId: t.id, name, status }).returning();
    if (roleKey) await db.insert(userRoles).values({ userId: u.id, roleId: await roleId(roleKey) });
    return u;
  };
  return { tenantId: t.id, mkUser, roleId };
}

const sub = (n: string) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: `p-${n}`, auth: `a-${n}` } });
const order = { orderId: "11111111-1111-4111-8111-111111111111", orderNumber: 7, total: "230.00", fulfillmentType: "delivery" as const };

const subs = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(pushSubscriptions));
const audits = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(auditEvents));
const endpoints = async (tenantId: string) => (await subs(tenantId)).map((r) => r.endpoint).sort();

afterEach(() => { vi.restoreAllMocks(); });

describe("savePushSubscription", () => {
  it("stores one row per device and audits it", async () => {
    const { tenantId, mkUser } = await seed("oa-1");
    const owner = await mkUser("Owner", "owner");
    await subscribe(tenantId, owner.id, { ...sub("phone"), userAgent: "UA" });
    await subscribe(tenantId, owner.id, sub("laptop"));
    expect(await endpoints(tenantId)).toEqual(["https://push.example/laptop", "https://push.example/phone"]);
    expect((await audits(tenantId)).filter((a) => a.action === "push.subscribed")).toHaveLength(2);
  });

  it("re-subscribing the same browser replaces its row, handing it to the user now signed in", async () => {
    const { tenantId, mkUser } = await seed("oa-2");
    const owner = await mkUser("Owner", "owner");
    const manager = await mkUser("Manager", "manager");
    await subscribe(tenantId, owner.id, sub("shared"));
    await subscribe(tenantId, manager.id, { endpoint: sub("shared").endpoint, keys: { p256dh: "new", auth: "new" } });
    const rows = await subs(tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: manager.id, p256dh: "new", auth: "new" });
  });

  it("refuses an endpoint that is not an https URL, or a subscription without keys", async () => {
    const { tenantId, mkUser } = await seed("oa-3");
    const owner = await mkUser("Owner", "owner");
    for (const endpoint of ["http://insecure.example/x", "ftp://push.example/x", "javascript:alert(1)", "not a url", ""]) {
      await expect(savePushSubscription(tenantId, owner.id, { endpoint, keys: { p256dh: "p", auth: "a" } }))
        .rejects.toThrow(InvalidPushSubscriptionError);
    }
    await expect(savePushSubscription(tenantId, owner.id, { endpoint: "https://push.example/x", keys: { p256dh: "", auth: "a" } }))
      .rejects.toThrow(InvalidPushSubscriptionError);
    expect(await subs(tenantId)).toHaveLength(0);
  });

  it("keeps at most ten devices per user — an eleventh retires the one subscribed longest ago", async () => {
    const { tenantId, mkUser } = await seed("oa-cap");
    const owner = await mkUser("Owner", "owner");
    const manager = await mkUser("Manager", "manager");
    await subscribe(tenantId, manager.id, sub("m")); // someone else's device is never counted or evicted
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_USER; i++) await subscribe(tenantId, owner.id, sub(`d${i}`));
    await subscribe(tenantId, owner.id, sub("newest"));

    const mine = (await subs(tenantId)).filter((r) => r.userId === owner.id).map((r) => r.endpoint);
    expect(mine).toHaveLength(10);
    expect(mine).not.toContain("https://push.example/d0");
    expect(mine).toContain("https://push.example/d1");
    expect(mine).toContain("https://push.example/newest");
    expect((await subs(tenantId)).filter((r) => r.userId === manager.id)).toHaveLength(1);
  });

  it("re-subscribing a device already held does not evict anything", async () => {
    const { tenantId, mkUser } = await seed("oa-cap2");
    const owner = await mkUser("Owner", "owner");
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_USER; i++) await subscribe(tenantId, owner.id, sub(`d${i}`));
    await subscribe(tenantId, owner.id, sub("d3"));
    expect(await subs(tenantId)).toHaveLength(10);
  });
});

describe("one browser, two tenants", () => {
  it("subscribing under tenant Y takes the browser's endpoint away from tenant X", async () => {
    const x = await seed("oa-x");
    const y = await seed("oa-y");
    const xOwner = await x.mkUser("X owner", "owner");
    const yOwner = await y.mkUser("Y owner", "owner");
    const browser = sub("the-one-browser");

    await subscribe(x.tenantId, xOwner.id, browser);
    // X's user walks away without signing out; Y's user signs in on the same
    // browser and turns push on. The browser hands back the SAME endpoint.
    await subscribe(y.tenantId, yOwner.id, browser);

    expect(await subs(x.tenantId)).toHaveLength(0);
    const [row] = await subs(y.tenantId);
    expect(row).toMatchObject({ tenantId: y.tenantId, userId: yOwner.id, endpoint: browser.endpoint });

    // An order in X must not reach the browser Y's staff now use…
    const provider = new FakePushProvider();
    expect(await sendOrderPlacedPush(x.tenantId, order, provider)).toMatchObject({ sent: 0 });
    expect(provider.sent).toHaveLength(0);
    // …and an order in Y reaches it exactly once.
    await sendOrderPlacedPush(y.tenantId, order, provider);
    expect(provider.sent.map((s) => s.subscription.endpoint)).toEqual([browser.endpoint]);
  });

  it("just opening the dashboard as tenant Y releases tenant X's stale subscription, and shows push as off", async () => {
    const x = await seed("oa-x2");
    const y = await seed("oa-y2");
    const xOwner = await x.mkUser("X owner", "owner");
    const yOwner = await y.mkUser("Y owner", "owner");
    const browser = sub("stale-browser");
    await subscribe(x.tenantId, xOwner.id, browser);

    expect(await reconcilePushSubscription(y.tenantId, yOwner.id, browser.endpoint)).toBe(false);

    expect(await subs(x.tenantId)).toHaveLength(0);
    expect(await subs(y.tenantId)).toHaveLength(0);
    const provider = new FakePushProvider();
    await sendOrderPlacedPush(x.tenantId, order, provider);
    expect(provider.sent).toHaveLength(0);
  });
});

describe("reconcilePushSubscription", () => {
  it("is on only when the server row belongs to this user in this tenant", async () => {
    const { tenantId, mkUser } = await seed("oa-rec1");
    const owner = await mkUser("Owner", "owner");
    expect(await reconcilePushSubscription(tenantId, owner.id, sub("d").endpoint)).toBe(false); // browser says yes, server has no row
    await subscribe(tenantId, owner.id, sub("d"));
    expect(await reconcilePushSubscription(tenantId, owner.id, sub("d").endpoint)).toBe(true);
    expect(await subs(tenantId)).toHaveLength(1);
  });

  it("releases a colleague's subscription on a shared machine rather than showing it as the caller's", async () => {
    const { tenantId, mkUser } = await seed("oa-rec2");
    const owner = await mkUser("Owner", "owner");
    const manager = await mkUser("Manager", "manager");
    await subscribe(tenantId, owner.id, sub("till"));
    expect(await reconcilePushSubscription(tenantId, manager.id, sub("till").endpoint)).toBe(false);
    expect(await subs(tenantId)).toHaveLength(0);
    expect((await audits(tenantId)).filter((a) => a.action === "push.subscription_released")).toHaveLength(1);
  });

  it("re-binds the row to the session now using the device, so signing out of it still removes it", async () => {
    const { tenantId, mkUser } = await seed("oa-rec3");
    const owner = await mkUser("Owner", "owner");
    await subscribe(tenantId, owner.id, sub("d"), { sessionToken: "old-session" });
    expect(await reconcilePushSubscription(tenantId, owner.id, sub("d").endpoint, { sessionToken: "new-session" })).toBe(true);
    await removePushSubscriptionsForSession(tenantId, "old-session");
    expect(await subs(tenantId)).toHaveLength(1);
    await removePushSubscriptionsForSession(tenantId, "new-session");
    expect(await subs(tenantId)).toHaveLength(0);
  });
});

describe("removePushSubscription", () => {
  it("removes only the caller's own device", async () => {
    const { tenantId, mkUser } = await seed("oa-4");
    const owner = await mkUser("Owner", "owner");
    const manager = await mkUser("Manager", "manager");
    await subscribe(tenantId, owner.id, sub("o"));
    await subscribe(tenantId, manager.id, sub("m"));
    await removePushSubscription(tenantId, manager.id, sub("o").endpoint); // not theirs
    expect(await subs(tenantId)).toHaveLength(2);
    await removePushSubscription(tenantId, owner.id, sub("o").endpoint);
    expect((await subs(tenantId)).map((r) => r.userId)).toEqual([manager.id]);
    expect((await audits(tenantId)).filter((a) => a.action === "push.unsubscribed")).toHaveLength(1);
  });
});

describe("removePushSubscriptionsForSession", () => {
  it("signing out removes the device that session subscribed, and no other", async () => {
    const { tenantId, mkUser } = await seed("oa-so1");
    const owner = await mkUser("Owner", "owner");
    await subscribe(tenantId, owner.id, sub("laptop"), { sessionToken: "laptop-session" });
    await subscribe(tenantId, owner.id, sub("phone"), { sessionToken: "phone-session" });
    expect(await removePushSubscriptionsForSession(tenantId, "laptop-session")).toBe(1);
    expect(await endpoints(tenantId)).toEqual(["https://push.example/phone"]);
    expect((await audits(tenantId)).filter((a) => a.action === "push.unsubscribed")).toHaveLength(1);
  });

  it("never stores the session token itself", async () => {
    const { tenantId, mkUser } = await seed("oa-so2");
    const owner = await mkUser("Owner", "owner");
    await subscribe(tenantId, owner.id, sub("d"), { sessionToken: "super-secret-token" });
    const [row] = await subs(tenantId);
    expect(row.sessionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain("super-secret-token");
  });

  it("does nothing for a session that subscribed no device", async () => {
    const { tenantId, mkUser } = await seed("oa-so3");
    const owner = await mkUser("Owner", "owner");
    await subscribe(tenantId, owner.id, sub("d")); // no session recorded
    expect(await removePushSubscriptionsForSession(tenantId, "some-session")).toBe(0);
    expect(await subs(tenantId)).toHaveLength(1);
  });
});

describe("orderPlacedMessage", () => {
  it("carries the order number, fulfilment type and total — and no customer details", () => {
    expect(orderPlacedMessage(order)).toEqual({
      title: "New order #7",
      body: "Delivery · 230.00",
      url: `/dashboard/orders/${order.orderId}`,
      tag: `order-${order.orderId}`,
    });
    expect(orderPlacedMessage({ ...order, fulfillmentType: "pickup" }).body).toBe("Pickup · 230.00");
  });
});

describe("sendOrderPlacedPush", () => {
  it("pushes the order to every subscribed device of active order-handling staff", async () => {
    const { tenantId, mkUser } = await seed("oa-5");
    const owner = await mkUser("Owner", "owner");
    const staff = await mkUser("Staff", "staff");
    await subscribe(tenantId, owner.id, sub("o1"));
    await subscribe(tenantId, owner.id, sub("o2"));
    await subscribe(tenantId, staff.id, sub("s"));

    const provider = new FakePushProvider();
    const result = await sendOrderPlacedPush(tenantId, order, provider);

    expect(result).toEqual({ sent: 3, pruned: 0, revoked: 0, failed: 0, credentialsRejected: false });
    expect(provider.sent.map((s) => s.subscription.endpoint).sort())
      .toEqual(["https://push.example/o1", "https://push.example/o2", "https://push.example/s"]);
    expect(provider.sent[0].message).toEqual(orderPlacedMessage(order));
  });

  it("never reaches another tenant's devices", async () => {
    const a = await seed("oa-6a");
    const b = await seed("oa-6b");
    await subscribe(a.tenantId, (await a.mkUser("A", "owner")).id, sub("a"));
    await subscribe(b.tenantId, (await b.mkUser("B", "owner")).id, sub("b"));
    const provider = new FakePushProvider();
    await sendOrderPlacedPush(a.tenantId, order, provider);
    expect(provider.sent.map((s) => s.subscription.endpoint)).toEqual(["https://push.example/a"]);
  });

  it.each(["owner", "manager", "staff", "pharmacist"] as const)("sends to a %s — every role that may work orders", async (role) => {
    const { tenantId, mkUser } = await seed(`oa-role-${role}`);
    await subscribe(tenantId, (await mkUser("U", role)).id, sub("d"));
    const provider = new FakePushProvider();
    expect(await sendOrderPlacedPush(tenantId, order, provider)).toMatchObject({ sent: 1, revoked: 0 });
  });

  it("does not send to — and deletes the subscription of — a user who no longer holds orders:manage", async () => {
    const { tenantId, mkUser, roleId } = await seed("oa-role-lost");
    const staff = await mkUser("Staff", "staff");
    const keeper = await mkUser("Owner", "owner");
    await subscribe(tenantId, staff.id, sub("was-staff"));
    await subscribe(tenantId, keeper.id, sub("owner"));
    // The staff role is taken away after they subscribed.
    await db.delete(userRoles).where(eq(userRoles.userId, staff.id));
    // A role that exists but grants no order permission does not qualify either.
    await db.insert(userRoles).values({ userId: staff.id, roleId: await roleId("super_admin") });

    const provider = new FakePushProvider();
    const result = await sendOrderPlacedPush(tenantId, order, provider);

    expect(result).toEqual({ sent: 1, pruned: 0, revoked: 1, failed: 0, credentialsRejected: false });
    expect(provider.sent.map((s) => s.subscription.endpoint)).toEqual(["https://push.example/owner"]);
    expect(await endpoints(tenantId)).toEqual(["https://push.example/owner"]);
    expect((await audits(tenantId)).filter((a) => a.action === "push.subscription_revoked")).toHaveLength(1);
  });

  it("does not send to — and deletes the subscription of — a user who has been deactivated", async () => {
    const { tenantId, mkUser } = await seed("oa-inactive");
    const left = await mkUser("Left", "manager");
    await subscribe(tenantId, left.id, sub("left"));
    await db.update(users).set({ status: "inactive" }).where(eq(users.id, left.id));

    const provider = new FakePushProvider();
    expect(await sendOrderPlacedPush(tenantId, order, provider)).toEqual({ sent: 0, pruned: 0, revoked: 1, failed: 0, credentialsRejected: false });
    expect(provider.sent).toHaveLength(0);
    expect(await subs(tenantId)).toHaveLength(0);
  });

  it("stays silent for a user who switched their alerts off, and keeps the subscription for when they switch back", async () => {
    const { tenantId, mkUser } = await seed("oa-muted");
    const owner = await mkUser("Owner", "owner");
    const manager = await mkUser("Manager", "manager");
    await subscribe(tenantId, owner.id, sub("o"));
    await subscribe(tenantId, manager.id, sub("m"));
    await setOrderAlertsEnabled(tenantId, owner.id, false);

    const provider = new FakePushProvider();
    expect(await sendOrderPlacedPush(tenantId, order, provider)).toEqual({ sent: 1, pruned: 0, revoked: 0, failed: 0, credentialsRejected: false });
    expect(provider.sent.map((s) => s.subscription.endpoint)).toEqual(["https://push.example/m"]);
    expect(await subs(tenantId)).toHaveLength(2);

    await setOrderAlertsEnabled(tenantId, owner.id, true);
    await sendOrderPlacedPush(tenantId, order, provider);
    expect(provider.sent).toHaveLength(3);
  });

  it.each([404, 410])("drops a subscription the push service says is gone (%i), and keeps the rest", async (status) => {
    const { tenantId, mkUser } = await seed(`oa-7-${status}`);
    const owner = await mkUser("Owner", "owner");
    await subscribe(tenantId, owner.id, sub("dead"));
    await subscribe(tenantId, owner.id, sub("alive"));
    const provider = new FakePushProvider();
    provider.failFor.set(sub("dead").endpoint, new PushSubscriptionGoneError(status));

    const result = await sendOrderPlacedPush(tenantId, order, provider);

    expect(result).toEqual({ sent: 1, pruned: 1, revoked: 0, failed: 0, credentialsRejected: false });
    expect(await endpoints(tenantId)).toEqual(["https://push.example/alive"]);
  });

  it.each([401, 403])("on a %i — VAPID credentials rejected — deletes NOTHING, stops the fan-out, and says why", async (status) => {
    const { tenantId, mkUser } = await seed(`oa-cred-${status}`);
    // A wrong VAPID_PRIVATE_KEY makes EVERY device answer like this. Deleting
    // on it would wipe the tenant's devices on the next order.
    const provider = new FakePushProvider();
    for (let i = 0; i < 12; i++) {
      const u = await mkUser(`U${i}`, "manager");
      await subscribe(tenantId, u.id, sub(`dev${i}`));
      provider.failFor.set(sub(`dev${i}`).endpoint, new PushCredentialsRejectedError(status));
    }
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await sendOrderPlacedPush(tenantId, order, provider);

    expect(result).toEqual({ sent: 0, pruned: 0, revoked: 0, failed: 0, credentialsRejected: true });
    expect(await subs(tenantId)).toHaveLength(12); // every row survives
    // It did not go on to hammer the push service with the other devices.
    expect(provider.attempts.length).toBeGreaterThan(0);
    expect(provider.attempts.length).toBeLessThan(12);
    // One error, naming the cause — not one per device.
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0][0])).toMatch(/\[order-alerts\].*VAPID credentials rejected/);
    expect(JSON.stringify(logged.mock.calls[0])).toContain(String(status));
    expect(JSON.stringify(logged.mock.calls[0])).not.toContain("dev0"); // the endpoint is a capability
    expect((await audits(tenantId)).filter((a) => a.action.startsWith("push.subscription_"))).toHaveLength(0);
  });

  it("skips — and keeps — a device subscribed under an earlier VAPID key, and still reaches the others", async () => {
    const { tenantId, mkUser } = await seed("oa-rotated");
    const owner = await mkUser("Owner", "owner");
    const manager = await mkUser("Manager", "manager");
    await subscribe(tenantId, owner.id, { ...sub("not-yet-reopened"), applicationServerKey: "OLD-KEY" });
    await subscribe(tenantId, manager.id, { ...sub("resubscribed"), applicationServerKey: "NEW-KEY" });
    await subscribe(tenantId, manager.id, sub("key-unknown")); // no key on record: given the benefit of the doubt
    const provider = new FakePushProvider();
    // What the push service would say if we tried the old one anyway.
    provider.failFor.set(sub("not-yet-reopened").endpoint, new PushCredentialsRejectedError(403));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await sendOrderPlacedPush(tenantId, order, provider, "NEW-KEY");

    expect(result).toEqual({ sent: 2, pruned: 0, revoked: 0, failed: 0, credentialsRejected: false });
    expect(provider.attempts).not.toContain(sub("not-yet-reopened").endpoint);
    expect(await subs(tenantId)).toHaveLength(3); // kept: reopening the dashboard there re-subscribes it
    expect(logged).not.toHaveBeenCalled();
  });

  it("stops pushing to a device whose session expired without a sign-out, and deletes its row", async () => {
    const { tenantId, mkUser } = await seed("oa-sess-expired");
    const owner = await mkUser("Owner", "owner");
    const lapsed = await subscribe(tenantId, owner.id, sub("lapsed"));
    await subscribe(tenantId, owner.id, sub("current"));
    await db.update(sessions).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(sessions.id, lapsed));

    const provider = new FakePushProvider();
    const result = await sendOrderPlacedPush(tenantId, order, provider);

    expect(result).toEqual({ sent: 1, pruned: 0, revoked: 1, failed: 0, credentialsRejected: false });
    expect(provider.sent.map((s) => s.subscription.endpoint)).toEqual(["https://push.example/current"]);
    expect(await endpoints(tenantId)).toEqual(["https://push.example/current"]);
    const [revoked] = (await audits(tenantId)).filter((a) => a.action === "push.subscription_revoked");
    expect(revoked.metadata).toMatchObject({ reason: "session_ended" });
  });

  it("stops pushing to a device whose session no longer exists at all", async () => {
    const { tenantId, mkUser } = await seed("oa-sess-gone");
    const owner = await mkUser("Owner", "owner");
    const token = await subscribe(tenantId, owner.id, sub("d"));
    await db.delete(sessions).where(eq(sessions.id, token)); // e.g. every session revoked on a password reset

    const provider = new FakePushProvider();
    expect(await sendOrderPlacedPush(tenantId, order, provider)).toMatchObject({ sent: 0, revoked: 1 });
    expect(await subs(tenantId)).toHaveLength(0);
  });

  it("does not accept another user's live session as cover, nor a subscription with no session on record", async () => {
    const { tenantId, mkUser } = await seed("oa-sess-other");
    const owner = await mkUser("Owner", "owner");
    const manager = await mkUser("Manager", "manager");
    const managersSession = await createSession(manager.id);
    await savePushSubscription(tenantId, owner.id, sub("borrowed"), { sessionToken: managersSession });
    await savePushSubscription(tenantId, owner.id, sub("sessionless"));

    const provider = new FakePushProvider();
    expect(await sendOrderPlacedPush(tenantId, order, provider)).toMatchObject({ sent: 0, revoked: 2 });
    expect(await subs(tenantId)).toHaveLength(0);
  });

  it("keeps a subscription whose send failed for any other reason, and logs the failure", async () => {
    const { tenantId, mkUser } = await seed("oa-8");
    const owner = await mkUser("Owner", "owner");
    await subscribe(tenantId, owner.id, sub("flaky"));
    const provider = new FakePushProvider();
    provider.failFor.set(sub("flaky").endpoint, Object.assign(new Error("push service 503"), { statusCode: 503 }));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await sendOrderPlacedPush(tenantId, order, provider)).toEqual({ sent: 0, pruned: 0, revoked: 0, failed: 1, credentialsRejected: false });
    expect(await subs(tenantId)).toHaveLength(1);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0][0])).toContain("[order-alerts]");
    expect(JSON.stringify(logged.mock.calls[0])).toContain("503");
    expect(JSON.stringify(logged.mock.calls[0])).not.toContain("flaky");
  });

  it("is a silent no-op when no provider is configured", async () => {
    const { tenantId, mkUser } = await seed("oa-9");
    await subscribe(tenantId, (await mkUser("Owner", "owner")).id, sub("x"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sendOrderPlacedPush(tenantId, order, null)).toEqual({ sent: 0, pruned: 0, revoked: 0, failed: 0, credentialsRejected: false });
    expect(logged).not.toHaveBeenCalled();
  });
});

describe("setOrderAlertsEnabled", () => {
  it("flips the user's own alert switch and audits it", async () => {
    const { tenantId, mkUser } = await seed("oa-10");
    const owner = await mkUser("Owner", "owner");
    expect(owner.orderAlertsEnabled).toBe(true); // on by default
    await setOrderAlertsEnabled(tenantId, owner.id, false);
    const [after] = await db.select().from(users).where(eq(users.id, owner.id));
    expect(after.orderAlertsEnabled).toBe(false);
    expect((await audits(tenantId)).filter((a) => a.action === "user.order_alerts_changed")).toHaveLength(1);
  });
});

describe("listNewOnlineOrders", () => {
  async function seedOrders(slug: string) {
    const { tenantId } = await seed(slug);
    const { branches } = await import("@/server/branches/schema");
    const { orders } = await import("@/server/ordering/schema");
    const [branch] = await withTenant(tenantId, (tx) => tx.insert(branches).values({ tenantId, name: "Main" }).returning());
    let n = 0;
    const mk = async (channel: "web" | "pos" | "whatsapp", placedAt: Date) => {
      n++;
      const [o] = await withTenant(tenantId, (tx) => tx.insert(orders).values({
        tenantId, branchId: branch.id, orderNumber: n, fulfillmentType: "pickup", status: "pending",
        channel, customerName: `C${n}`, customerPhone: "01000000000",
        subtotal: "100", vatRateSnapshot: "14", vatAmount: "14", deliveryFee: "0", total: "114.00",
        statusToken: `tok-${slug}-${n}`, placedAt,
      }).returning());
      return o;
    };
    return { tenantId, mk };
  }
  const NOW = new Date("2026-12-06T12:00:00Z");
  const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);

  it("with no cursor, returns only the just-placed orders as a baseline and the server's clock as the cursor", async () => {
    const { listNewOnlineOrders } = await import("./service");
    const { tenantId, mk } = await seedOrders("oa-f1");
    await mk("web", ago(3600));
    const recent = await mk("web", ago(10));
    const feed = await listNewOnlineOrders(tenantId, null, NOW);
    expect(feed.orders.map((o) => o.id)).toEqual([recent.id]);
    expect(feed.cursor).toBe(NOW.toISOString());
  });

  it("returns web and WhatsApp orders placed since the cursor, never POS sales, and no customer details", async () => {
    const { listNewOnlineOrders } = await import("./service");
    const { tenantId, mk } = await seedOrders("oa-f2");
    const cursor = ago(300);
    await mk("web", ago(900));
    const web = await mk("web", ago(120));
    const wa = await mk("whatsapp", ago(60));
    await mk("pos", ago(30));
    const feed = await listNewOnlineOrders(tenantId, cursor, NOW);
    expect(feed.orders.map((o) => o.id).sort()).toEqual([web.id, wa.id].sort());
    expect(feed.orders.find((o) => o.id === web.id)).toEqual({
      id: web.id, orderNumber: web.orderNumber, total: "114.00", fulfillmentType: "pickup",
    });
  });

  it("looks back past the cursor, so an order whose transaction committed after the last poll is not lost", async () => {
    const { listNewOnlineOrders } = await import("./service");
    const { tenantId, mk } = await seedOrders("oa-f3");
    const cursor = ago(8);
    // placed_at is stamped when the transaction STARTS; this one began before
    // the previous poll's cursor and committed after it.
    const slow = await mk("web", ago(20));
    const feed = await listNewOnlineOrders(tenantId, cursor, NOW);
    expect(feed.orders.map((o) => o.id)).toEqual([slow.id]);
  });

  it("is tenant-scoped", async () => {
    const { listNewOnlineOrders } = await import("./service");
    const a = await seedOrders("oa-f4a");
    const b = await seedOrders("oa-f4b");
    await a.mk("web", ago(5));
    expect((await listNewOnlineOrders(b.tenantId, null, NOW)).orders).toEqual([]);
  });
});
