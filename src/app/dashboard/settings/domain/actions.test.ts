import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans, startTrial } from "@/server/subscription";
import { can } from "@/server/rbac/authorize";
import type { Permission, RoleKey } from "@/server/rbac/permissions";
import { FakeDomainProvider } from "@/server/domains/fake-provider";
import { getCustomDomain } from "@/server/domains/service";

const state = vi.hoisted(() => ({
  user: null as { tenantId: string; user: { id: string }; roleKeys: RoleKey[] } | null,
  provider: null as unknown,
}));

vi.mock("@/server/auth/dashboard-context", () => ({
  requireDashboardUser: async () => {
    if (!state.user) throw new Error("no user");
    return state.user;
  },
  authorizeDashboardOrRedirect: async (ctx: { roleKeys: RoleKey[] }, permission: Permission) => {
    if (!can(ctx.roleKeys, permission)) throw new Error(`NEXT_REDIRECT /dashboard/denied?permission=${permission}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest" }) }));
vi.mock("@/server/domains/active-provider", () => ({ activeDomainProvider: () => state.provider }));

const { addDomainAction, refreshDomainAction, removeDomainAction } = await import("./actions");

async function seed(slug: string, role: RoleKey, plan = "enterprise") {
  await seedDefaultPlans();
  const [t] = await db.insert(tenants).values({ slug, name: slug, country: "EG", status: "active" }).returning();
  await startTrial(t.id, plan);
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "U", email: `${role}-${slug}@x.com`, status: "active" }).returning();
  state.user = { tenantId: t.id, user: { id: u.id }, roleKeys: [role] };
  return t.id;
}
const form = (hostname: string) => {
  const f = new FormData();
  f.set("hostname", hostname);
  return f;
};

let provider: FakeDomainProvider;
beforeEach(() => {
  provider = new FakeDomainProvider();
  state.provider = provider;
});

describe("Settings → Domain actions", () => {
  it("lets the owner add, check and remove a domain", async () => {
    const tenantId = await seed("roma", "owner");
    expect(await addDomainAction(form("www.mystore.com"))).toBeUndefined();
    expect((await getCustomDomain(tenantId))?.hostname).toBe("www.mystore.com");

    provider.setOwnershipVerified("www.mystore.com");
    provider.setDnsConfigured("www.mystore.com");
    // A check moments after adding is throttled: the provider is not asked again.
    const calls = provider.calls.length;
    expect(await refreshDomainAction()).toEqual({ status: "pending" });
    expect(provider.calls.length).toBe(calls);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 21_000);
    try {
      expect(await refreshDomainAction()).toEqual({ status: "certificate_issued" });
    } finally {
      vi.useRealTimers();
    }
    const [t] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
    expect(t.customDomain).toBe("www.mystore.com");

    expect(await removeDomainAction()).toBeUndefined();
    expect(await getCustomDomain(tenantId)).toBeNull();
  });

  it("is owner only: a manager is sent to the denied page and nothing changes", async () => {
    const tenantId = await seed("roma", "manager");
    await expect(addDomainAction(form("www.mystore.com"))).rejects.toThrow(/denied\?permission=tenant:manage/);
    await expect(removeDomainAction()).rejects.toThrow(/denied/);
    await expect(refreshDomainAction()).rejects.toThrow(/denied/);
    expect(await getCustomDomain(tenantId)).toBeNull();
    expect(provider.calls).toEqual([]);
  });

  it("returns the plan gate as a readable error", async () => {
    await seed("roma", "owner", "basic");
    expect(await addDomainAction(form("www.mystore.com"))).toEqual({
      error: "The custom_domain feature isn't available on your current plan.",
    });
  });

  it("returns a readable error for a bad host", async () => {
    await seed("roma", "owner");
    const res = await addDomainAction(form("roma.serveos.localhost"));
    expect(res).toEqual({ error: "That address belongs to the platform. Enter a domain you own." });
  });

  it("says so when no provider is configured on this environment", async () => {
    await seed("roma", "owner");
    state.provider = null;
    expect(await addDomainAction(form("www.mystore.com"))).toEqual({ error: "Custom domains aren't available on this environment yet." });
  });
});
