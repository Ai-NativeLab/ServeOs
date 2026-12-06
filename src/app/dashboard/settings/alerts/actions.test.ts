import { describe, it, expect, vi, beforeEach } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { getOrderEmailAlerts } from "@/server/tenancy/settings";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import type { RoleKey } from "@/server/rbac/permissions";

const redirectMock = vi.fn((path: string) => {
  throw new Error(`NEXT_REDIRECT: ${path}`);
});
vi.mock("next/navigation", () => ({ redirect: (path: string) => redirectMock(path) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest" }) }));

let current: DashboardContext | null = null;
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: async () => {
    if (!current) throw new Error("NEXT_REDIRECT: /login");
    return current;
  },
}));

import { saveOrderEmailAlertsAction } from "./actions";

async function seed(slug: string, roleKeys: RoleKey[]) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "U" }).returning();
  current = { user: u, tenantId: t.id, tenant: t, roleKeys } as unknown as DashboardContext;
  return t.id;
}
const form = (on: boolean) => {
  const f = new FormData();
  if (on) f.set("orderEmailAlerts", "true"); // an unchecked box sends nothing
  return f;
};

beforeEach(() => { current = null; });

describe("saveOrderEmailAlertsAction — permission gate", () => {
  it("staff cannot change the tenant's order-email setting", async () => {
    const tenantId = await seed("oa-set-staff", ["staff"]);
    await expect(saveOrderEmailAlertsAction(form(true)))
      .rejects.toThrow(/NEXT_REDIRECT: \/dashboard\/denied\?permission=fulfillment%3Amanage/);
    expect(await getOrderEmailAlerts(tenantId)).toBe(false);
  });

  it.each(["owner", "manager"] as const)("a %s can turn order emails on and off again", async (role) => {
    const tenantId = await seed(`oa-set-${role}`, [role]);
    await saveOrderEmailAlertsAction(form(true));
    expect(await getOrderEmailAlerts(tenantId)).toBe(true);
    await saveOrderEmailAlertsAction(form(false));
    expect(await getOrderEmailAlerts(tenantId)).toBe(false);
  });

  it("nobody signed in is sent to the login page", async () => {
    await expect(saveOrderEmailAlertsAction(form(true))).rejects.toThrow(/NEXT_REDIRECT: \/login/);
  });
});
