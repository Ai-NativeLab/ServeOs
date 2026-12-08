import { describe, it, expect, vi, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import type { DashboardContext } from "@/server/auth/dashboard-context";

vi.mock("next/navigation", () => ({ redirect: (p: string) => { throw new Error(`NEXT_REDIRECT: ${p}`); } }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest" }) }));
const requireDashboardUserMock = vi.fn();
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: () => requireDashboardUserMock(),
}));

import { createWebhookEndpointAction, sendTestEventAction, setEndpointContactAction } from "./actions";
import { listWebhookEndpoints } from "@/server/webhooks/endpoints";
import { seedApiTenant } from "@/server/public-api/test-helpers";

const owner = (tenantId: string, userId: string) =>
  ({ user: { id: userId }, tenantId, tenant: {}, roleKeys: ["owner"] }) as unknown as DashboardContext;

// A public IP literal: passes the SSRF guard with no DNS lookup (no network in tests).
const URL_OK = "https://93.184.216.34/hook";

beforeEach(() => { requireDashboardUserMock.mockReset(); });

describe("webhook settings actions: personal data (#262 review)", () => {
  it("refuses an order-event endpoint until the owner ticks the acknowledgement", async () => {
    const t = await seedApiTenant();
    requireDashboardUserMock.mockResolvedValue(owner(t.tenantId, t.userId));
    const fd = new FormData();
    fd.set("url", URL_OK); fd.append("events", "order.created");
    expect(await createWebhookEndpointAction(fd)).toEqual({ error: expect.stringContaining("personal data") });
    expect(await listWebhookEndpoints(t.tenantId)).toHaveLength(0);

    fd.set("personalDataAcknowledged", "on");
    const res = await createWebhookEndpointAction(fd);
    expect(res && "secret" in res).toBe(true);
    const [ep] = await listWebhookEndpoints(t.tenantId);
    expect(ep.includeCustomerContact).toBe(false);
  });

  it("includes contact fields only when the owner ticks that option", async () => {
    const t = await seedApiTenant();
    requireDashboardUserMock.mockResolvedValue(owner(t.tenantId, t.userId));
    const fd = new FormData();
    fd.set("url", URL_OK); fd.append("events", "order.created");
    fd.set("personalDataAcknowledged", "on"); fd.set("includeCustomerContact", "on");
    await createWebhookEndpointAction(fd);
    const [ep] = await listWebhookEndpoints(t.tenantId);
    expect(ep.includeCustomerContact).toBe(true);
    await setEndpointContactAction(ep.id, false);
    expect((await listWebhookEndpoints(t.tenantId))[0].includeCustomerContact).toBe(false);
  });

  it("send test event answers a missing endpoint with a message, not a crash", async () => {
    const t = await seedApiTenant();
    requireDashboardUserMock.mockResolvedValue(owner(t.tenantId, t.userId));
    expect(await sendTestEventAction(randomUUID())).toEqual({ ok: false, message: expect.stringContaining("not found") });
  });
});
