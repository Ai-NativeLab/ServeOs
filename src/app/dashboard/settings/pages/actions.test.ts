import { describe, it, expect, vi, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { getPublishedHome, getPublishedPage, getPageForEditor, defaultDocument } from "@/server/pages";
import { getThemeForPreview } from "@/server/themes";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import type { RoleKey } from "@/server/rbac/permissions";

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
  openPageAction, savePageDraftAction, publishPageAction, discardPageDraftAction, revertPageAction, unpublishPageAction,
  issuePagePreviewLinkAction, createCustomPageAction, deleteCustomPageAction,
} from "./actions";
import { listPages } from "@/server/pages";

let n = 0;
async function seed(role: RoleKey, plan = "pro") {
  const slug = `pages-act-${n++}`;
  const [tenant] = await db.insert(tenants).values({ slug, name: "Roma", country: "EG", vertical: "restaurant", status: "active" }).returning();
  await seedDefaultPlans();
  await startTrial(tenant.id, plan);
  const [user] = await db.insert(users).values({ tenantId: tenant.id, name: "Staff", email: `${slug}@staff.test`, status: "active" }).returning();
  requireDashboardUserMock.mockResolvedValue({ user, tenantId: tenant.id, tenant, roleKeys: [role] } as DashboardContext);
  return { tenantId: tenant.id, userId: user.id, slug };
}

const reordered = () => ({ ...defaultDocument("home"), sections: [...defaultDocument("home").sections].reverse() });

beforeEach(() => {
  redirectMock.mockClear();
  requireDashboardUserMock.mockReset();
});

describe("page editor actions", () => {
  it("a manager rearranges the home page and publishes it, audited under their name", async () => {
    const { tenantId, userId } = await seed("manager");
    const opened = await openPageAction("home");
    if (!("id" in opened)) throw new Error("expected an id");
    expect(await savePageDraftAction(opened.id, reordered())).toEqual({ ok: true });
    expect(await getPublishedHome(tenantId)).toBeNull();
    expect(await publishPageAction(opened.id, reordered())).toEqual({ ok: true });
    expect((await getPublishedHome(tenantId))?.sections.map((s) => s.type)).toEqual(["catalog", "banners"]);
    const [ev] = await withTenant(tenantId, (tx) =>
      tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, "page.published"))));
    expect(ev.actorUserId).toBe(userId);
    expect(ev.metadata).toMatchObject({ roleKey: "manager" });
  });

  it("an owner publishes a returns policy page", async () => {
    const { tenantId } = await seed("owner");
    const opened = await openPageAction("returns");
    if (!("id" in opened)) throw new Error("expected an id");
    const { draft } = await getPageForEditor(tenantId, opened.id);
    const doc = { ...draft, sections: [{ ...draft.sections[0], settings: { ...draft.sections[0].settings, bodyEn: "14 days." } }] };
    expect(await publishPageAction(opened.id, doc)).toEqual({ ok: true });
    expect((await getPublishedPage(tenantId, "returns"))?.doc.titleEn).toBe("Returns policy");
  });

  it("answers a domain refusal with its message and changes nothing", async () => {
    const { tenantId } = await seed("owner");
    const opened = await openPageAction("home");
    if (!("id" in opened)) throw new Error("expected an id");
    const bad = { ...defaultDocument("home"), sections: [] };
    const res = await publishPageAction(opened.id, bad);
    expect(res).toMatchObject({ error: expect.stringMatching(/catalog/i) });
    expect(await getPublishedHome(tenantId)).toBeNull();
    expect(await openPageAction("nope")).toMatchObject({ error: expect.any(String) });
  });

  it("discard, revert and unpublish go through the same checks", async () => {
    const { tenantId } = await seed("owner");
    const opened = await openPageAction("home");
    if (!("id" in opened)) throw new Error("expected an id");
    await publishPageAction(opened.id, defaultDocument("home"));
    await publishPageAction(opened.id, reordered());
    expect(await revertPageAction(opened.id)).toEqual({ ok: true });
    expect(await unpublishPageAction(opened.id)).toEqual({ ok: true });
    expect(await getPublishedHome(tenantId)).toBeNull();
    expect(await discardPageDraftAction(opened.id)).toEqual({ ok: true });
  });

  it("staff without storefront:design are sent away before anything happens", async () => {
    const { tenantId } = await seed("staff");
    await expect(openPageAction("home")).rejects.toThrow(/NEXT_REDIRECT/);
    expect(redirectMock).toHaveBeenCalled();
    // The refusal itself is recorded; no page was created.
    const actions = (await withTenant(tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions.filter((a) => a.startsWith("page."))).toEqual([]);
  });

  it("the preview link opens the page on the store's own host with a live preview token", async () => {
    const { tenantId, slug } = await seed("owner");
    const home = await openPageAction("home");
    const about = await openPageAction("about");
    if (!("id" in home) || !("id" in about)) throw new Error("expected ids");
    const link = await issuePagePreviewLinkAction(home.id);
    const url = new URL(link.url);
    expect(url.hostname.startsWith(`${slug}.`)).toBe(true);
    expect(url.pathname).toBe("/");
    expect(url.searchParams.get("pagesPreview")).toBe("1");
    expect(await getThemeForPreview(tenantId, url.searchParams.get("themePreview"))).not.toBeNull();
    expect(new URL((await issuePagePreviewLinkAction(about.id)).url).pathname).toBe("/pages/about");
  });

  it("creates a custom page with its own address and deletes it", async () => {
    const { tenantId } = await seed("owner");
    const res = await createCustomPageAction({ slug: "our-story", titleEn: "Our story", titleAr: "قصتنا" });
    if (!("id" in res)) throw new Error(JSON.stringify(res));
    expect((await listPages(tenantId)).map((p) => p.slug)).toEqual(["our-story"]);
    expect(await createCustomPageAction({ slug: "our-story", titleEn: "Again", titleAr: "" })).toMatchObject({ error: expect.any(String) });
    expect(await createCustomPageAction({ slug: "Returns!", titleEn: "X", titleAr: "" })).toMatchObject({ error: expect.any(String) });
    expect(await deleteCustomPageAction(res.id)).toEqual({ ok: true });
    expect(await listPages(tenantId)).toEqual([]);
  });
});
