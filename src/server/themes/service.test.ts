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
import { FeatureNotAvailableError } from "@/server/entitlements";
import { plans, subscriptions } from "@/server/subscription/schema";
import { storefrontThemes, storefrontThemePreviewTokens } from "./schema";
import { presetTokens, themeFromLegacy } from "./presets";
import {
  getThemeState, getPublishedTheme, saveThemeDraft, discardThemeDraft, publishTheme,
  revertPublishedTheme, issueThemePreviewToken, getThemeForPreview, InvalidThemeError, NoThemeDraftError,
  restoreOriginalLook, AlreadyOriginalLookError, renewThemePreviewToken, PREVIEW_TTL_MS, MAX_LIVE_PREVIEW_TOKENS,
} from "./index";

/** Every preview token of the store, expired a second ago. */
async function expire(tenantId: string) {
  await withTenant(tenantId, (tx) => tx.update(storefrontThemePreviewTokens).set({ expiresAt: new Date(Date.now() - 1000) }));
}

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

describe("concurrent publishes", () => {
  it("serialise on the theme row: the later publish's revert target is the earlier one, never a stale look", async () => {
    const { tenantId, audit } = await setup();
    await saveThemeDraft(tenantId, { preset: "classic", tokens: dark }, audit);
    await publishTheme(tenantId, audit);
    const x = { preset: "warm_bistro", tokens: presetTokens("warm_bistro", "restaurant") };
    const y = { preset: "fresh_cafe", tokens: presetTokens("fresh_cafe", "restaurant") };
    await Promise.all([publishTheme(tenantId, audit, x), publishTheme(tenantId, audit, y)]);

    const state = await getThemeState(tenantId);
    const live = state.published?.preset;
    expect(["warm_bistro", "fresh_cafe"]).toContain(live);
    // Each publish published exactly what it was given…
    const [ev1, ev2] = (await events(tenantId, "theme.published")).slice(1);
    for (const ev of [ev1, ev2]) {
      const m = ev.metadata as { before: { preset: string }; after: { preset: string } };
      expect(m.before.preset).not.toBe(m.after.preset);
    }
    // …and the one that won replaced the other, so that is what a revert restores.
    expect(state.revertTarget?.preset).toBe(live === "warm_bistro" ? "fresh_cafe" : "warm_bistro");
  });

  it("a publish with an input saves it as the draft and publishes it in one step, audited as both", async () => {
    const { tenantId, audit } = await setup();
    await publishTheme(tenantId, audit, { preset: "dark_luxe", tokens: presetTokens("dark_luxe", "restaurant") });
    expect((await getPublishedTheme(tenantId))?.preset).toBe("dark_luxe");
    expect(await events(tenantId, "theme.draft_saved")).toHaveLength(1);
    await expect(publishTheme(tenantId, audit, { preset: "nope", tokens: dark })).rejects.toBeInstanceOf(InvalidThemeError);
  });
});

describe("what a publish changes for shoppers", () => {
  it("the published event records every area that renders differently from before — button labels included", async () => {
    const { tenantId, audit } = await setup();
    await saveThemeDraft(tenantId, { preset: "classic", tokens: presetTokens("classic", "restaurant") }, audit);
    await publishTheme(tenantId, audit);
    const [ev] = await events(tenantId, "theme.published");
    const changes = (ev.metadata as { changes: { area: string; from: string; to: string }[] }).changes;
    expect(changes).toContainEqual(expect.objectContaining({ area: "buttonLabels", from: "#ffffff", to: "#1a0f0a" }));
    expect(changes.map((c) => c.area)).not.toContain("buttons");
  });
});

describe("restoreOriginalLook (Reset to Default, #197)", () => {
  it("after two publishes, returns the store to its pre-theme rendering; a revert undoes it", async () => {
    const { tenantId, audit } = await setup({ primaryColor: "#1E3A8A" });
    await saveThemeDraft(tenantId, { preset: "classic", tokens: dark }, audit);
    await publishTheme(tenantId, audit);
    const second = { ...dark, primary: "#3366cc" };
    await saveThemeDraft(tenantId, { preset: "classic", tokens: second }, audit);
    await publishTheme(tenantId, audit);

    await restoreOriginalLook(tenantId, audit);
    expect(await getPublishedTheme(tenantId)).toBeNull();
    const state = await getThemeState(tenantId);
    // The editor starts again from the store's own look, in its own colour.
    expect(state.draft).toEqual(themeFromLegacy("#1E3A8A", "restaurant"));
    expect(state.draftSaved).toBe(false);
    expect(state.canRevert).toBe(true);
    expect(state.revertTarget?.tokens.primary).toBe("#3366cc");
    const [ev] = await events(tenantId, "theme.original_restored");
    expect(ev.metadata).toMatchObject({ before: { tokens: { primary: "#3366cc" } }, after: null, roleKey: "owner" });

    await revertPublishedTheme(tenantId, audit);
    expect((await getPublishedTheme(tenantId))?.tokens.primary).toBe("#3366cc");
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("is refused when the store already shows its original look, and writes nothing", async () => {
    const { tenantId, audit } = await setup();
    await expect(restoreOriginalLook(tenantId, audit)).rejects.toBeInstanceOf(AlreadyOriginalLookError);
    expect(await events(tenantId, "theme.original_restored")).toHaveLength(0);
  });

  it("is allowed on every plan, even for a store that lost custom_theme", async () => {
    const { tenantId, audit } = await setup();
    await saveThemeDraft(tenantId, { preset: "dark_luxe", tokens: { ...presetTokens("dark_luxe", "restaurant"), radius: "xl" } }, audit);
    await publishTheme(tenantId, audit);
    const [basic] = await db.select().from(plans).where(eq(plans.key, "basic"));
    await db.update(subscriptions).set({ planId: basic.id }).where(eq(subscriptions.tenantId, tenantId));
    await restoreOriginalLook(tenantId, audit);
    expect(await getPublishedTheme(tenantId)).toBeNull();
  });
});

describe("preview tokens", () => {
  it("open the saved draft for this store only, until they expire — and issuing one is not an audit event", async () => {
    const a = await setup();
    const b = await setup();
    await saveThemeDraft(a.tenantId, { preset: "classic", tokens: dark }, a.audit);
    const { token, expiresAt } = await issueThemePreviewToken(a.tenantId);
    expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
    // A preview link changes nothing a shopper sees: publish, discard, revert
    // and settings changes are audited; issuing a link is not.
    expect(await events(a.tenantId, "theme.preview_link_issued")).toHaveLength(0);

    expect((await getThemeForPreview(a.tenantId, token))?.tokens.background).toBe("#121212");
    expect(await getThemeForPreview(a.tenantId, `${token}x`)).toBeNull();
    expect(await getThemeForPreview(a.tenantId, "")).toBeNull();
    expect(await getThemeForPreview(b.tenantId, token)).toBeNull();

    // The hash, never the token, is stored.
    const rows = await withTenant(a.tenantId, (tx) => tx.select().from(storefrontThemePreviewTokens));
    expect(rows).toHaveLength(1);
    expect(rows[0].tokenHash).not.toContain(token);

    await expire(a.tenantId);
    expect(await getThemeForPreview(a.tenantId, token)).toBeNull();
  });

  it("several customizer sessions each keep their own live token", async () => {
    const { tenantId, audit } = await setup();
    await saveThemeDraft(tenantId, { preset: "classic", tokens: dark }, audit);
    const first = await issueThemePreviewToken(tenantId);
    const second = await issueThemePreviewToken(tenantId);
    expect(first.token).not.toBe(second.token);
    expect(await getThemeForPreview(tenantId, first.token)).not.toBeNull();
    expect(await getThemeForPreview(tenantId, second.token)).not.toBeNull();
  });

  it("a live token is renewed for another full period; an expired or unknown one is not", async () => {
    const { tenantId } = await setup();
    const { token } = await issueThemePreviewToken(tenantId);
    await withTenant(tenantId, (tx) => tx.update(storefrontThemePreviewTokens).set({ expiresAt: new Date(Date.now() + 60_000) }));
    const renewed = await renewThemePreviewToken(tenantId, token);
    expect(renewed?.expiresAt.getTime()).toBeGreaterThan(Date.now() + PREVIEW_TTL_MS - 60_000);
    expect(await getThemeForPreview(tenantId, token)).not.toBeNull();

    expect(await renewThemePreviewToken(tenantId, "not-a-token")).toBeNull();
    await expire(tenantId);
    expect(await renewThemePreviewToken(tenantId, token)).toBeNull();
    expect(await getThemeForPreview(tenantId, token)).toBeNull();
    expect(await events(tenantId, "theme.preview_link_renewed")).toHaveLength(0);
  });

  it("issuing drops the store's expired tokens and keeps at most a bounded number live", async () => {
    const { tenantId } = await setup();
    await issueThemePreviewToken(tenantId);
    await expire(tenantId);
    const tokens = [];
    for (let i = 0; i < MAX_LIVE_PREVIEW_TOKENS + 2; i++) tokens.push((await issueThemePreviewToken(tenantId)).token);
    const rows = await withTenant(tenantId, (tx) => tx.select().from(storefrontThemePreviewTokens));
    expect(rows).toHaveLength(MAX_LIVE_PREVIEW_TOKENS);
    // The newest survive; the oldest live ones made room.
    expect(await getThemeForPreview(tenantId, tokens[tokens.length - 1])).not.toBeNull();
    expect(await getThemeForPreview(tenantId, tokens[0])).toBeNull();
  });

  it("previews the legacy-derived draft when nothing was saved yet", async () => {
    const { tenantId } = await setup({ primaryColor: "#1E3A8A" });
    const { token } = await issueThemePreviewToken(tenantId);
    expect(await getThemeForPreview(tenantId, token)).toEqual(themeFromLegacy("#1E3A8A", "restaurant"));
  });

  it("isolates preview tokens per tenant and fails closed outside withTenant", async () => {
    const a = await setup();
    const b = await setup();
    await issueThemePreviewToken(a.tenantId);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(storefrontThemePreviewTokens))).toHaveLength(0);
    expect(await db.select().from(storefrontThemePreviewTokens)).toHaveLength(0);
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

describe("plan gating (custom_theme, via entitlements)", () => {
  async function onBasic(over: Partial<Parameters<typeof setup>[0]> = {}) {
    const s = await setup(over);
    const [basic] = await db.select().from(plans).where(eq(plans.key, "basic"));
    await db.update(subscriptions).set({ planId: basic.id }).where(eq(subscriptions.tenantId, s.tenantId));
    return s;
  }
  const custom = { preset: "dark_luxe", tokens: { ...presetTokens("dark_luxe", "restaurant"), radius: "xl" } };

  it("every plan can save and publish a preset, with its own brand colour", async () => {
    const { tenantId, audit } = await onBasic();
    const t = { preset: "dark_luxe", tokens: { ...presetTokens("dark_luxe", "restaurant"), primary: "#b8860b" } };
    await saveThemeDraft(tenantId, t, audit);
    await publishTheme(tenantId, audit);
    expect((await getPublishedTheme(tenantId))?.tokens.primary).toBe("#b8860b");
    expect((await getThemeState(tenantId)).canCustomize).toBe(false);
  });

  it("custom token edits need custom_theme: save and publish are refused, nothing changes", async () => {
    const { tenantId, audit } = await onBasic();
    await expect(saveThemeDraft(tenantId, custom, audit)).rejects.toBeInstanceOf(FeatureNotAvailableError);
    expect((await getThemeState(tenantId)).draftSaved).toBe(false);
    expect(await events(tenantId, "theme.draft_saved")).toHaveLength(0);
  });

  it("a plan with custom_theme can edit any token", async () => {
    const { tenantId, audit } = await setup(); // pro
    await saveThemeDraft(tenantId, custom, audit);
    await publishTheme(tenantId, audit);
    expect((await getPublishedTheme(tenantId))?.tokens.radius).toBe("xl");
    expect((await getThemeState(tenantId)).canCustomize).toBe(true);
  });

  it("a store that loses the feature keeps its published custom theme but cannot edit it, or revert back into one", async () => {
    const { tenantId, audit } = await setup(); // pro
    await saveThemeDraft(tenantId, custom, audit);
    await publishTheme(tenantId, audit);
    const [basic] = await db.select().from(plans).where(eq(plans.key, "basic"));
    await db.update(subscriptions).set({ planId: basic.id }).where(eq(subscriptions.tenantId, tenantId));

    // Still live, exactly as published.
    expect((await getPublishedTheme(tenantId))?.tokens.radius).toBe("xl");
    // Editing it (even only the brand colour, since the rest stays custom) is refused.
    await expect(saveThemeDraft(tenantId, { ...custom, tokens: { ...custom.tokens, primary: "#123456" } }, audit))
      .rejects.toBeInstanceOf(FeatureNotAvailableError);
    // Republishing a custom draft saved before the downgrade is refused too.
    await expect(publishTheme(tenantId, audit)).rejects.toBeInstanceOf(FeatureNotAvailableError);
    expect((await getPublishedTheme(tenantId))?.tokens.radius).toBe("xl");

    // Switching to a preset is allowed…
    await saveThemeDraft(tenantId, { preset: "warm_bistro", tokens: presetTokens("warm_bistro", "restaurant") }, audit);
    await publishTheme(tenantId, audit);
    // …but reverting back into the custom theme is not.
    await expect(revertPublishedTheme(tenantId, audit)).rejects.toBeInstanceOf(FeatureNotAvailableError);
    expect((await getPublishedTheme(tenantId))?.preset).toBe("warm_bistro");
  });
});
