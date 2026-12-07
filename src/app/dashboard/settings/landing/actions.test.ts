import { describe, it, expect, vi, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { getLandingForEditor, getPublishedLanding, listLandingPages } from "@/server/landing";
import { landingStore } from "@/server/landing/test-helpers";
import { getThemeForPreview } from "@/server/themes";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import type { RoleKey } from "@/server/rbac/permissions";
import { users } from "@/server/auth/schema";

const redirectMock = vi.fn((path: string) => {
  const err = new Error(`NEXT_REDIRECT: ${path}`) as Error & { digest: string };
  err.digest = `NEXT_REDIRECT;replace;${path};307;;`;
  throw err;
});
vi.mock("next/navigation", () => ({ redirect: (path: string) => redirectMock(path) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "198.51.100.9" }) }));
const requireDashboardUserMock = vi.fn();
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: () => requireDashboardUserMock(),
}));

import {
  createLandingAction, publishLandingAction, duplicateLandingAction, issueLandingPreviewLinkAction, saveLandingDraftAction,
} from "./actions";

async function as(role: RoleKey) {
  const s = await landingStore();
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, s.tenantId));
  const [user] = await db.select().from(users).where(eq(users.id, s.userId));
  requireDashboardUserMock.mockResolvedValue({ user, tenantId: s.tenantId, tenant, roleKeys: [role] } as DashboardContext);
  return s;
}

beforeEach(() => {
  redirectMock.mockClear();
  requireDashboardUserMock.mockReset();
});

describe("landing page actions", () => {
  it("a manager creates a landing page from a product, publishes it and duplicates it, audited under their name", async () => {
    const s = await as("manager");
    const created = await createLandingAction({ productId: s.productId, slug: "clay-mug" });
    if (!("id" in created)) throw new Error(JSON.stringify(created));
    const { draft } = await getLandingForEditor(s.tenantId, created.id);
    expect(await saveLandingDraftAction(created.id, draft)).toEqual({ ok: true });
    expect(await publishLandingAction(created.id, draft)).toEqual({ ok: true });
    expect((await getPublishedLanding(s.tenantId, "clay-mug"))?.id).toBe(created.id);
    const copy = await duplicateLandingAction(created.id);
    expect(copy).toMatchObject({ id: expect.any(String) });
    expect((await listLandingPages(s.tenantId)).map((p) => p.slug)).toEqual(["clay-mug", "clay-mug-copy"]);
    const [ev] = await withTenant(s.tenantId, (tx) =>
      tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, s.tenantId), eq(auditEvents.action, "landing.published"))));
    expect(ev.actorUserId).toBe(s.userId);
  });

  it("refusals come back as messages", async () => {
    const s = await as("owner");
    expect(await createLandingAction({ productId: s.productId, slug: "Not OK" })).toMatchObject({ error: expect.any(String) });
    const created = await createLandingAction({ productId: s.productId, slug: "mug" });
    if (!("id" in created)) throw new Error("expected an id");
    expect(await publishLandingAction(created.id, { v: 1, titleEn: "x", titleAr: "", sections: [] })).toMatchObject({ error: expect.stringMatching(/order form/i) });
  });

  it("staff cannot use them", async () => {
    const s = await as("staff");
    await expect(createLandingAction({ productId: s.productId, slug: "mug" })).rejects.toThrow(/NEXT_REDIRECT/);
  });

  it("the preview link opens /lp/<slug> on the store's own host with a live token", async () => {
    const s = await as("owner");
    const created = await createLandingAction({ productId: s.productId, slug: "mug" });
    if (!("id" in created)) throw new Error("expected an id");
    const url = new URL((await issueLandingPreviewLinkAction(created.id)).url);
    expect(url.hostname.startsWith(`${s.slug}.`)).toBe(true);
    expect(url.pathname).toBe("/lp/mug");
    expect(await getThemeForPreview(s.tenantId, url.searchParams.get("themePreview"))).not.toBeNull();
  });
});
