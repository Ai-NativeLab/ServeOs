import { describe, it, expect, vi, beforeEach } from "vitest";
import type { DashboardContext } from "@/server/auth/dashboard-context";

const redirectMock = vi.fn((path: string) => {
  const err = new Error(`NEXT_REDIRECT: ${path}`) as Error & { digest: string };
  err.digest = `NEXT_REDIRECT;replace;${path};307;;`;
  throw err;
});
vi.mock("next/navigation", () => ({ redirect: (path: string) => redirectMock(path) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest" }) }));
const requireDashboardUserMock = vi.fn();
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: () => requireDashboardUserMock(),
}));

import { createApiKeyAction, revokeApiKeyAction } from "./actions";
import { createWebhookEndpointAction } from "../webhooks/actions";
import { listApiKeys, resolveApiKey } from "@/server/public-api/keys";
import { seedApiTenant } from "@/server/public-api/test-helpers";

function ctxFor(tenantId: string, userId: string, role: string): DashboardContext {
  return { user: { id: userId }, tenantId, tenant: {}, roleKeys: [role] } as unknown as DashboardContext;
}

beforeEach(() => { redirectMock.mockClear(); requireDashboardUserMock.mockReset(); });

describe("API key and webhook settings actions (#262)", () => {
  it("a manager is sent to the denial screen and nothing is created", async () => {
    const t = await seedApiTenant();
    requireDashboardUserMock.mockResolvedValue(ctxFor(t.tenantId, t.userId, "manager"));
    const fd = new FormData();
    fd.set("name", "x"); fd.append("scopes", "orders:read");
    await expect(createApiKeyAction(fd)).rejects.toThrow("NEXT_REDIRECT");
    expect(redirectMock).toHaveBeenCalledWith("/dashboard/denied?permission=integrations%3Amanage");
    expect(await listApiKeys(t.tenantId)).toHaveLength(0);
    const wf = new FormData();
    wf.set("url", "https://hooks.example.com/x"); wf.append("events", "order.created");
    await expect(createWebhookEndpointAction(wf)).rejects.toThrow("NEXT_REDIRECT");
  });

  it("the owner creates a key (secret returned once) and revokes it", async () => {
    const t = await seedApiTenant();
    requireDashboardUserMock.mockResolvedValue(ctxFor(t.tenantId, t.userId, "owner"));
    const fd = new FormData();
    fd.set("name", "ERP"); fd.append("scopes", "orders:read"); fd.append("scopes", "bogus");
    const res = await createApiKeyAction(fd);
    expect(res && "secret" in res).toBe(true);
    if (!res || !("secret" in res)) return;
    const [key] = await listApiKeys(t.tenantId);
    expect(key.scopes).toEqual(["orders:read"]);
    expect(key.createdByUserId).toBe(t.userId);
    await revokeApiKeyAction(key.id);
    expect(await resolveApiKey(res.secret)).toBeNull();
  });

  it("returns a readable error for an unsafe webhook URL", async () => {
    const t = await seedApiTenant();
    requireDashboardUserMock.mockResolvedValue(ctxFor(t.tenantId, t.userId, "owner"));
    const wf = new FormData();
    wf.set("url", "https://127.0.0.1/hook"); wf.append("events", "order.created");
    expect(await createWebhookEndpointAction(wf)).toEqual({ error: expect.stringContaining("private") });
  });
});
