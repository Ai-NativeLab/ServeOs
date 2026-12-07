import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { auditEvents } from "@/server/audit/schema";
import { verifyChain } from "@/server/audit/verifier";
import type { AuditActorInput } from "@/server/audit/service";
import { storefrontThemes } from "./schema";
import { presetTokens, themeFromLegacy } from "./presets";
import {
  getThemeState, getPublishedTheme, saveThemeDraft, discardThemeDraft, publishTheme,
  revertPublishedTheme, issueThemePreviewToken, getThemeForPreview, InvalidThemeError, NoThemeDraftError,
} from "./index";

let n = 0;
async function setup(opts: { primaryColor?: string; vertical?: "restaurant" | "retail" } = {}) {
  const [t] = await db.insert(tenants).values({
    slug: `theme-${n++}`, name: "T", country: "EG", vertical: opts.vertical ?? "restaurant",
    ...(opts.primaryColor ? { primaryColor: opts.primaryColor } : {}),
  }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `theme-${n}@x.com`, status: "active" }).returning();
  const audit: AuditActorInput = {
    actorUserId: u.id, actorType: "user", roleKey: "owner",
    fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null },
  };
  return { tenantId: t.id, userId: u.id, audit };
}

async function events(tenantId: string, action: string) {
  return withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));
}

const dark = { ...presetTokens("classic", "restaurant"), background: "#121212", surface: "#1e1e1e", text: "#f2ede4", mutedText: "#a39e93" };

describe("theme state", () => {
  it("a store that never opened the customizer has no published theme, and its first draft is its legacy look", async () => {
    const { tenantId } = await setup({ primaryColor: "#1E3A8A" });
    expect(await getPublishedTheme(tenantId)).toBeNull();
    const state = await getThemeState(tenantId);
    expect(state.published).toBeNull();
    expect(state.draft).toEqual(themeFromLegacy("#1E3A8A", "restaurant"));
    expect(state.draftSaved).toBe(false);
    expect(state.canRevert).toBe(false);
  });
});

describe("saveThemeDraft", () => {
  it("stores a validated draft without publishing it, and audits", async () => {
    const { tenantId, audit } = await setup();
    await saveThemeDraft(tenantId, { preset: "classic", tokens: { ...dark, primary: "#D4AF37" } }, audit);
    const state = await getThemeState(tenantId);
    expect(state.draft?.tokens.primary).toBe("#d4af37");
    expect(state.draftSaved).toBe(true);
    expect(await getPublishedTheme(tenantId)).toBeNull();
    const [ev] = await events(tenantId, "theme.draft_saved");
    expect(ev.metadata).toMatchObject({ preset: "classic", roleKey: "owner" });
  });

  it("refuses an invalid token set and names the fields", async () => {
    const { tenantId, audit } = await setup();
    const err = await saveThemeDraft(tenantId, { preset: "classic", tokens: { ...dark, text: "red;}" } }, audit).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidThemeError);
    expect((err as InvalidThemeError).fields).toContain("text");
    await expect(saveThemeDraft(tenantId, { preset: "nope", tokens: dark }, audit)).rejects.toBeInstanceOf(InvalidThemeError);
    expect((await getThemeState(tenantId)).draftSaved).toBe(false);
  });
});

describe("publish, discard, revert", () => {
  it("publish makes the draft live and keeps what it replaced for one-step revert", async () => {
    const { tenantId, userId, audit } = await setup();
    await expect(publishTheme(tenantId, audit)).rejects.toBeInstanceOf(NoThemeDraftError);

    await saveThemeDraft(tenantId, { preset: "classic", tokens: dark }, audit);
    await publishTheme(tenantId, audit);
    const live = await getPublishedTheme(tenantId);
    expect(live?.tokens.background).toBe("#121212");
    const state = await getThemeState(tenantId);
    expect(state.canRevert).toBe(true);
    expect(state.publishedBy).toBe(userId);
    expect(await events(tenantId, "theme.published")).toHaveLength(1);

    // Revert from the first publish → back to the original (no theme) look.
    await revertPublishedTheme(tenantId, audit);
    expect(await getPublishedTheme(tenantId)).toBeNull();
    expect((await getThemeState(tenantId)).canRevert).toBe(false);
    expect(await events(tenantId, "theme.reverted")).toHaveLength(1);
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("revert after a second publish restores the first", async () => {
    const { tenantId, audit } = await setup();
    await saveThemeDraft(tenantId, { preset: "classic", tokens: dark }, audit);
    await publishTheme(tenantId, audit);
    await saveThemeDraft(tenantId, { preset: "classic", tokens: { ...dark, primary: "#3366cc" } }, audit);
    await publishTheme(tenantId, audit);
    expect((await getPublishedTheme(tenantId))?.tokens.primary).toBe("#3366cc");
    await revertPublishedTheme(tenantId, audit);
    expect((await getPublishedTheme(tenantId))?.tokens.primary).toBe(dark.primary);
  });

  it("discard throws away unpublished edits", async () => {
    const { tenantId, audit } = await setup();
    await saveThemeDraft(tenantId, { preset: "classic", tokens: dark }, audit);
    await publishTheme(tenantId, audit);
    await saveThemeDraft(tenantId, { preset: "classic", tokens: { ...dark, primary: "#3366cc" } }, audit);
    await discardThemeDraft(tenantId, audit);
    expect((await getThemeState(tenantId)).draft?.tokens.primary).toBe(dark.primary);
    expect(await events(tenantId, "theme.draft_discarded")).toHaveLength(1);
  });

  it("a malformed stored theme is ignored, never rendered", async () => {
    const { tenantId } = await setup();
    await withTenant(tenantId, (tx) => tx.insert(storefrontThemes).values({
      tenantId, published: { v: 1, preset: "classic", tokens: { ...dark, text: "red;}body{x" } },
    }));
    expect(await getPublishedTheme(tenantId)).toBeNull();
  });
});

describe("preview tokens", () => {
  it("open the saved draft for this store only, until they expire", async () => {
    const a = await setup();
    const b = await setup();
    await saveThemeDraft(a.tenantId, { preset: "classic", tokens: dark }, a.audit);
    const { token, expiresAt } = await issueThemePreviewToken(a.tenantId, a.audit);
    expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await events(a.tenantId, "theme.preview_link_issued")).toHaveLength(1);

    expect((await getThemeForPreview(a.tenantId, token))?.tokens.background).toBe("#121212");
    expect(await getThemeForPreview(a.tenantId, `${token}x`)).toBeNull();
    expect(await getThemeForPreview(a.tenantId, "")).toBeNull();
    expect(await getThemeForPreview(b.tenantId, token)).toBeNull();

    // The hash, never the token, is stored.
    const [row] = await withTenant(a.tenantId, (tx) => tx.select().from(storefrontThemes));
    expect(row.previewTokenHash).not.toContain(token);

    await withTenant(a.tenantId, (tx) => tx.update(storefrontThemes).set({ previewExpiresAt: new Date(Date.now() - 1000) }));
    expect(await getThemeForPreview(a.tenantId, token)).toBeNull();
  });

  it("previews the legacy-derived draft when nothing was saved yet", async () => {
    const { tenantId, audit } = await setup({ primaryColor: "#1E3A8A" });
    const { token } = await issueThemePreviewToken(tenantId, audit);
    expect(await getThemeForPreview(tenantId, token)).toEqual(themeFromLegacy("#1E3A8A", "restaurant"));
  });
});

describe("storefront_themes RLS", () => {
  it("isolates rows per tenant and fails closed outside withTenant", async () => {
    const a = await setup();
    const b = await setup();
    await saveThemeDraft(a.tenantId, { preset: "classic", tokens: dark }, a.audit);
    expect(await withTenant(a.tenantId, (tx) => tx.select().from(storefrontThemes))).toHaveLength(1);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(storefrontThemes))).toHaveLength(0);
    expect(await db.select().from(storefrontThemes)).toHaveLength(0);
  });
});
