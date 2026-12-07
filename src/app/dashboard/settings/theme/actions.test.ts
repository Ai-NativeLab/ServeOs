import { describe, it, expect, vi, beforeEach } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { getPublishedTheme, getThemeState, getThemeForPreview } from "@/server/themes";
import { presetTokens } from "@/server/themes/presets";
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
  saveThemeDraftAction, publishThemeAction, discardThemeDraftAction, revertThemeAction, issueThemePreviewLinkAction,
  restoreOriginalLookAction, renewThemePreviewLinkAction,
} from "./actions";

let n = 0;
async function seed(role: RoleKey, plan = "pro") {
  const slug = `theme-act-${n++}`;
  const [tenant] = await db.insert(tenants).values({ slug, name: "Roma", country: "EG", vertical: "restaurant", status: "active" }).returning();
  await seedDefaultPlans();
  await startTrial(tenant.id, plan);
  const [user] = await db.insert(users).values({ tenantId: tenant.id, name: "Staff", email: `${slug}@staff.test`, status: "active" }).returning();
  requireDashboardUserMock.mockResolvedValue({ user, tenantId: tenant.id, tenant, roleKeys: [role] } as DashboardContext);
  return { tenantId: tenant.id, userId: user.id, slug };
}

const luxe = { preset: "dark_luxe", tokens: presetTokens("dark_luxe", "restaurant") };

beforeEach(() => {
  redirectMock.mockClear();
  requireDashboardUserMock.mockReset();
});

describe("theme customizer actions", () => {
  it("a manager saves a draft, publishes it and reverts — each audited under their name", async () => {
    const { tenantId, userId } = await seed("manager");
    expect(await saveThemeDraftAction(luxe)).toEqual({ ok: true });
    expect(await getPublishedTheme(tenantId)).toBeNull();

    expect(await publishThemeAction(luxe)).toEqual({ ok: true });
    expect((await getPublishedTheme(tenantId))?.preset).toBe("dark_luxe");

    expect(await revertThemeAction()).toEqual({ ok: true });
    expect(await getPublishedTheme(tenantId)).toBeNull();

    const trail = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).orderBy(auditEvents.seq));
    const mine = trail.filter((a) => a.action.startsWith("theme."));
    expect(mine.map((a) => a.action)).toEqual(["theme.draft_saved", "theme.draft_saved", "theme.published", "theme.reverted"]);
    for (const a of mine) {
      expect(a.actorUserId).toBe(userId);
      expect(a.fingerprint.ip).toBe("198.51.100.9");
    }
  });

  it("publish publishes exactly what the editor shows, unsaved edits included", async () => {
    const { tenantId } = await seed("owner");
    await saveThemeDraftAction(luxe);
    const edited = { ...luxe, tokens: { ...luxe.tokens, primary: "#b8860b" } };
    expect(await publishThemeAction(edited)).toEqual({ ok: true });
    expect((await getPublishedTheme(tenantId))?.tokens.primary).toBe("#b8860b");
  });

  it("returns the store to its original look after two publishes, audited, and answers a second try with a message", async () => {
    const { tenantId } = await seed("manager");
    await publishThemeAction(luxe);
    await publishThemeAction({ ...luxe, tokens: { ...luxe.tokens, primary: "#b8860b" } });
    expect(await restoreOriginalLookAction()).toEqual({ ok: true });
    expect(await getPublishedTheme(tenantId)).toBeNull();
    expect(await restoreOriginalLookAction()).toEqual({ error: "Your storefront already shows its original look." });
    const trail = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(trail.filter((a) => a.action === "theme.original_restored")).toHaveLength(1);
  });

  it("discard returns the draft to the published theme", async () => {
    const { tenantId } = await seed("owner");
    await publishThemeAction(luxe);
    await saveThemeDraftAction({ ...luxe, tokens: { ...luxe.tokens, primary: "#b8860b" } });
    expect(await discardThemeDraftAction()).toEqual({ ok: true });
    expect((await getThemeState(tenantId)).draft.tokens.primary).toBe(luxe.tokens.primary);
  });

  it("answers invalid input and impossible requests with a message, not a crash", async () => {
    await seed("owner");
    const bad = await saveThemeDraftAction({ ...luxe, tokens: { ...luxe.tokens, text: "red;}body{" } });
    expect(bad).toEqual({ error: expect.stringContaining("text") });
    expect(await revertThemeAction()).toEqual({ error: "There is no earlier theme to revert to." });
    expect(await publishThemeAction({ preset: "nope", tokens: {} })).toEqual({ error: expect.stringContaining("preset") });
  });

  it("issues a preview link to the store's own storefront that opens the draft", async () => {
    const { tenantId, slug } = await seed("owner");
    await saveThemeDraftAction(luxe);
    const res = await issueThemePreviewLinkAction();
    if (!("url" in res)) throw new Error("expected a url");
    const url = new URL(res.url);
    expect(url.hostname.startsWith(`${slug}.`)).toBe(true);
    expect(res.origin).toBe(url.origin);
    const token = url.searchParams.get("themePreview");
    expect((await getThemeForPreview(tenantId, token))?.preset).toBe("dark_luxe");
  });

  it("renews this session's preview link without reloading it, and says when it has expired; neither is audited", async () => {
    const { tenantId } = await seed("owner");
    const res = await issueThemePreviewLinkAction();
    const token = new URL(res.url).searchParams.get("themePreview")!;
    expect(new Date(res.expiresAt).getTime()).toBeGreaterThan(Date.now());
    const renewed = await renewThemePreviewLinkAction(token);
    expect("expiresAt" in renewed && new Date(renewed.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(await renewThemePreviewLinkAction("unknown-token")).toEqual({ expired: true });
    const trail = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(trail.filter((a) => a.action.startsWith("theme.preview"))).toEqual([]);
  });

  it("is refused to staff, and changes nothing", async () => {
    const { tenantId } = await seed("staff");
    await expect(saveThemeDraftAction(luxe)).rejects.toThrow(/NEXT_REDIRECT/);
    await expect(publishThemeAction(luxe)).rejects.toThrow(/NEXT_REDIRECT/);
    await expect(issueThemePreviewLinkAction()).rejects.toThrow(/NEXT_REDIRECT/);
    await expect(renewThemePreviewLinkAction("x")).rejects.toThrow(/NEXT_REDIRECT/);
    expect(redirectMock).toHaveBeenCalledWith(expect.stringContaining("/dashboard/denied?permission=storefront%3Adesign"));
    expect((await getThemeState(tenantId)).draftSaved).toBe(false);
  });

  it("on a plan without custom_theme: a preset with its brand colour publishes, a custom edit is answered with the plan message", async () => {
    const { tenantId } = await seed("owner", "basic");
    expect(await publishThemeAction({ ...luxe, tokens: { ...luxe.tokens, primary: "#b8860b" } })).toEqual({ ok: true });
    const res = await publishThemeAction({ ...luxe, tokens: { ...luxe.tokens, fontPairing: "clean" } });
    expect(res).toEqual({ error: expect.stringContaining("custom_theme") });
    expect((await getPublishedTheme(tenantId))?.tokens.fontPairing).toBe(luxe.tokens.fontPairing);
  });
});
