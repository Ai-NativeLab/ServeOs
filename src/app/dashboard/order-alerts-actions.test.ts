import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users, sessions } from "@/server/auth/schema";
import { createSession } from "@/server/auth/session";
import { pushSubscriptions } from "@/server/order-alerts";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import type { RoleKey } from "@/server/rbac/permissions";

/** A denied permission redirects to the denial screen (#172); `redirect`
 *  works by throwing, which is what stops the action body from running. */
const redirectMock = vi.fn((path: string) => {
  throw new Error(`NEXT_REDIRECT: ${path}`);
});
vi.mock("next/navigation", () => ({ redirect: (path: string) => redirectMock(path) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let cookieJar = new Map<string, string>();
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest" }),
  cookies: async () => ({
    get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined),
    delete: (name: string) => void cookieJar.delete(name),
  }),
}));

let current: DashboardContext | null = null;
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: async () => {
    if (!current) throw new Error("NEXT_REDIRECT: /login");
    return current;
  },
}));

import {
  subscribePushAction, unsubscribePushAction, pushStatusAction, setOrderAlertsEnabledAction,
} from "./order-alerts-actions";
import { signOutAction } from "./actions";

async function seed(slug: string, roleKeys: RoleKey[]) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "U", email: `${slug}@x.com` }).returning();
  const ctx = { user: u, tenantId: t.id, tenant: t, roleKeys } as unknown as DashboardContext;
  return { tenantId: t.id, user: u, ctx };
}
const subs = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(pushSubscriptions));
const device = { endpoint: "https://push.example/device", keys: { p256dh: "p", auth: "a" } };

beforeEach(() => {
  redirectMock.mockClear();
  cookieJar = new Map();
  current = null;
});

describe("order-alert actions — permission gate", () => {
  // Every dashboard role today holds orders:manage; the gate is still what
  // keeps a role-less account, or a future role without it, out.
  it.each([[[] as RoleKey[]], [["super_admin"] as RoleKey[]]])(
    "a user without orders:manage (%j) can neither subscribe, query, unsubscribe nor change the switch",
    async (roleKeys) => {
      const s = await seed(`oa-act-deny-${roleKeys.length}`, roleKeys);
      current = s.ctx;

      await expect(subscribePushAction(device)).rejects.toThrow(/NEXT_REDIRECT: \/dashboard\/denied\?permission=orders%3Amanage/);
      await expect(pushStatusAction(device.endpoint)).rejects.toThrow(/denied/);
      await expect(unsubscribePushAction(device.endpoint)).rejects.toThrow(/denied/);
      await expect(setOrderAlertsEnabledAction(false)).rejects.toThrow(/denied/);

      expect(await subs(s.tenantId)).toHaveLength(0);
      const [u] = await db.select().from(users).where(eq(users.id, s.user.id));
      expect(u.orderAlertsEnabled).toBe(true);
    },
  );

  it("nobody signed in is sent to the login page and writes nothing", async () => {
    await expect(subscribePushAction(device)).rejects.toThrow(/NEXT_REDIRECT: \/login/);
    await expect(setOrderAlertsEnabledAction(false)).rejects.toThrow(/NEXT_REDIRECT: \/login/);
  });

  it("staff — who hold orders:manage — may subscribe their own device and flip their own switch", async () => {
    const s = await seed("oa-act-staff", ["staff"]);
    current = s.ctx;
    expect(await subscribePushAction(device)).toBeUndefined();
    expect(await pushStatusAction(device.endpoint)).toBe(true);
    await setOrderAlertsEnabledAction(false);
    const [u] = await db.select().from(users).where(eq(users.id, s.user.id));
    expect(u.orderAlertsEnabled).toBe(false);
    await unsubscribePushAction(device.endpoint);
    expect(await subs(s.tenantId)).toHaveLength(0);
    expect(await pushStatusAction(device.endpoint)).toBe(false);
  });

  it("returns the domain message for a bad subscription instead of crashing", async () => {
    const s = await seed("oa-act-bad", ["owner"]);
    current = s.ctx;
    const result = await subscribePushAction({ endpoint: "http://not-https.example/x", keys: { p256dh: "p", auth: "a" } });
    expect(result).toEqual({ error: expect.stringContaining("Could not enable notifications") });
    expect(await subs(s.tenantId)).toHaveLength(0);
  });

  it("acts only as the signed-in user — the subscription cannot be planted on someone else", async () => {
    const s = await seed("oa-act-self", ["owner"]);
    current = s.ctx;
    await subscribePushAction({ ...device, userId: "someone-else", tenantId: "another-tenant" } as never);
    const [row] = await subs(s.tenantId);
    expect(row).toMatchObject({ userId: s.user.id, tenantId: s.tenantId });
  });
});

describe("subscribePushAction — what it records", () => {
  it("records the session the device is used under and the VAPID key it subscribed with", async () => {
    const s = await seed("oa-act-rec", ["owner"]);
    current = s.ctx;
    cookieJar.set("serveos_session", await createSession(s.user.id));
    await subscribePushAction({ ...device, applicationServerKey: "BKey_used-by-this-browser" });
    const [row] = await subs(s.tenantId);
    expect(row.applicationServerKey).toBe("BKey_used-by-this-browser");
    expect(row.sessionHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("sign-out", () => {
  it("removes the push subscription of the device being signed out of, and leaves the user's other devices", async () => {
    const s = await seed("oa-signout", ["owner"]);
    current = s.ctx;
    const laptop = await createSession(s.user.id);
    const phone = await createSession(s.user.id);

    cookieJar.set("serveos_session", phone);
    await subscribePushAction({ endpoint: "https://push.example/phone", keys: { p256dh: "p", auth: "a" } });
    cookieJar.set("serveos_session", laptop);
    await subscribePushAction({ endpoint: "https://push.example/laptop", keys: { p256dh: "p", auth: "a" } });
    expect(await subs(s.tenantId)).toHaveLength(2);

    await expect(signOutAction()).rejects.toThrow(/NEXT_REDIRECT: \/login/);

    expect((await subs(s.tenantId)).map((r) => r.endpoint)).toEqual(["https://push.example/phone"]);
    expect(await db.select().from(sessions).where(eq(sessions.id, laptop))).toHaveLength(0);
    expect(cookieJar.has("serveos_session")).toBe(false);
  });

  it("a different tenant's user signing in on that browser afterwards finds push off", async () => {
    const x = await seed("oa-signout-x", ["owner"]);
    const y = await seed("oa-signout-y", ["owner"]);
    const browser = { endpoint: "https://push.example/one-browser", keys: { p256dh: "p", auth: "a" } };

    current = x.ctx;
    cookieJar.set("serveos_session", await createSession(x.user.id));
    await subscribePushAction(browser);
    await expect(signOutAction()).rejects.toThrow(/login/);
    expect(await subs(x.tenantId)).toHaveLength(0);

    current = y.ctx;
    cookieJar.set("serveos_session", await createSession(y.user.id));
    // The browser still holds its PushSubscription object; the server does not agree.
    expect(await pushStatusAction(browser.endpoint)).toBe(false);
    expect(await subs(y.tenantId)).toHaveLength(0);
  });
});
