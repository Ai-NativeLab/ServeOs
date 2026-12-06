import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { customers } from "@/server/customers/schema";
import { registerCustomer } from "@/server/customers/service";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import type { RoleKey } from "@/server/rbac/permissions";

const redirectMock = vi.fn((path: string) => {
  const err = new Error(`NEXT_REDIRECT: ${path}`) as Error & { digest: string };
  err.digest = `NEXT_REDIRECT;replace;${path};307;;`;
  throw err;
});
vi.mock("next/navigation", () => ({ redirect: (path: string) => redirectMock(path) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "198.51.100.7" }) }));

const requireDashboardUserMock = vi.fn();
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: () => requireDashboardUserMock(),
}));

import { setCustomerStatusAction } from "./actions";

async function seedShop(slug: string, role: RoleKey) {
  const [tenant] = await db.insert(tenants).values({ slug, name: "Roma Pizza", country: "EG", vertical: "restaurant", status: "active" }).returning();
  const [user] = await db.insert(users).values({ tenantId: tenant.id, name: "Staff", email: `${slug}@staff.test`, status: "active" }).returning();
  requireDashboardUserMock.mockResolvedValue({ user, tenantId: tenant.id, tenant, roleKeys: [role] } as DashboardContext);
  const customer = await registerCustomer(tenant.id, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
  return { tenantId: tenant.id, userId: user.id, customer };
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

const statusOf = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => (await tx.select().from(customers).where(eq(customers.id, id)))[0].status);

beforeEach(() => {
  redirectMock.mockClear();
  requireDashboardUserMock.mockReset();
});

describe("disabling a customer from the dashboard", () => {
  it("a manager disables and re-enables a customer, and both are audited under their name", async () => {
    const { tenantId, userId, customer } = await seedShop("dca-1", "manager");

    expect(await setCustomerStatusAction(form({ customerId: customer.id, status: "disabled" }))).toBeUndefined();
    expect(await statusOf(tenantId, customer.id)).toBe("disabled");
    expect(await setCustomerStatusAction(form({ customerId: customer.id, status: "active" }))).toBeUndefined();
    expect(await statusOf(tenantId, customer.id)).toBe("active");

    const trail = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).orderBy(auditEvents.seq));
    const mine = trail.filter((a) => a.action === "customer.disabled" || a.action === "customer.enabled");
    expect(mine.map((a) => [a.action, a.actorUserId, a.fingerprint.ip])).toEqual([
      ["customer.disabled", userId, "198.51.100.7"], ["customer.enabled", userId, "198.51.100.7"],
    ]);
  });

  it("is refused to a role without the customers permission, and changes nothing", async () => {
    const { tenantId, customer } = await seedShop("dca-2", "staff");
    await expect(setCustomerStatusAction(form({ customerId: customer.id, status: "disabled" }))).rejects.toThrow(/NEXT_REDIRECT/);
    expect(redirectMock).toHaveBeenCalledWith(expect.stringContaining("/dashboard/denied"));
    expect(await statusOf(tenantId, customer.id)).toBe("active");
  });

  it("answers with a message, not a crash, for a customer that does not exist or a status it does not know", async () => {
    const { tenantId, customer } = await seedShop("dca-3", "owner");
    expect(await setCustomerStatusAction(form({ customerId: "8b0d6f0e-1b1c-4b8e-9a51-2f6a2b7c9d10", status: "disabled" })))
      .toEqual({ error: "Customer not found" });
    expect(await setCustomerStatusAction(form({ customerId: "not-a-uuid", status: "disabled" }))).toEqual({ error: "Customer not found" });
    expect(await setCustomerStatusAction(form({ customerId: customer.id, status: "banned" }))).toEqual({ error: "Unknown status" });
    expect(await statusOf(tenantId, customer.id)).toBe("active");
  });

  it("never passes an unexpected failure's own text to the browser", async () => {
    const { customer } = await seedShop("dca-4", "owner");
    const service = await import("@/server/customers/service");
    const failing = vi.spyOn(service, "setCustomerStatus")
      .mockRejectedValueOnce(new Error('relation "customers" at 10.0.0.5:5432 password=hunter2'));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await setCustomerStatusAction(form({ customerId: customer.id, status: "disabled" })))
      .toEqual({ error: "Could not update the customer. Please try again." });
    failing.mockRestore();
    logged.mockRestore();
  });
});
