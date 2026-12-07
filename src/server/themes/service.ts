import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, inArray, lte } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { tenants } from "@/server/tenancy/schema";
import { getVerticalDescriptor, type VerticalId } from "@/server/verticals";
import { storefrontThemes, storefrontThemePreviewTokens, type StorefrontThemeRow } from "./schema";
import { isPresetId, parseStoredTheme, parseThemeTokens, type StoredTheme } from "./tokens";
import { themeFromLegacy } from "./presets";
import { AlreadyOriginalLookError, InvalidThemeError, NoThemeDraftError, NothingToRevertError } from "./errors";
import { lookChanges, originalLook, themeLook, type LookChange } from "./look";
import { requiresCustomTheme } from "./gating";
import { hasFeature, FeatureNotAvailableError } from "@/server/entitlements";

/** How long a customizer preview link stays valid. */
export const PREVIEW_TTL_MS = 60 * 60 * 1000;

export type ThemeState = {
  /** What the editor starts from: the saved draft, else the published theme, else the store's legacy look. */
  draft: StoredTheme;
  /** True when `draft` is a saved row value (so it can be published). */
  draftSaved: boolean;
  /** Null = the store renders as it did before themes existed. */
  published: StoredTheme | null;
  publishedAt: Date | null;
  publishedBy: string | null;
  canRevert: boolean;
  /** The plan includes `custom_theme`: tokens beyond preset + brand colour may be edited. */
  canCustomize: boolean;
  /** What a revert would restore (null = the original look). Meaningful only when canRevert. */
  revertTarget: StoredTheme | null;
};

export type ThemeDraftInput = { preset: unknown; tokens: unknown };

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

async function readRow(tx: Tx, tenantId: string): Promise<StorefrontThemeRow | null> {
  const [row] = await tx.select().from(storefrontThemes).where(eq(storefrontThemes.tenantId, tenantId)).limit(1);
  return row ?? null;
}

/**
 * The store's theme row, locked FOR UPDATE until the transaction ends.
 * Publish, revert and restore read `published` to decide what becomes the
 * revert target; without the lock two concurrent publishes would both read
 * the same "before" and one would record a look that was never replaced.
 * `ensure` creates an empty row first, so even a store's very first publish
 * has a row to lock.
 */
async function lockRow(tx: Tx, tenantId: string, ensure = false): Promise<StorefrontThemeRow | null> {
  if (ensure) await tx.insert(storefrontThemes).values({ tenantId }).onConflictDoNothing();
  const [row] = await tx.select().from(storefrontThemes).where(eq(storefrontThemes.tenantId, tenantId)).for("update").limit(1);
  return row ?? null;
}

/** `previous` is `{ theme }` when a revert is possible. */
function revertTargetOf(row: StorefrontThemeRow | null): { theme: StoredTheme | null } | null {
  const prev = row?.previous as { theme?: unknown } | null | undefined;
  if (!prev || typeof prev !== "object" || !("theme" in prev)) return null;
  if (prev.theme === null) return { theme: null };
  const theme = parseStoredTheme(prev.theme);
  return theme ? { theme } : null;
}

async function tenantLook(tenantId: string): Promise<{ primaryColor: string | null; vertical: VerticalId }> {
  // tenants is a control table (no RLS) → plain db, as the tenancy service does.
  const [t] = await db
    .select({ primaryColor: tenants.primaryColor, vertical: tenants.vertical })
    .from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  return { primaryColor: t?.primaryColor ?? null, vertical: (t?.vertical ?? "restaurant") as VerticalId };
}

/**
 * What shoppers would see differently going from `before` to `after` (null =
 * the original, pre-theme look) — recorded on every event that changes the
 * live storefront, so the trail says what actually moved, labels included.
 */
async function liveChanges(tenantId: string, before: StoredTheme | null, after: StoredTheme | null): Promise<LookChange[]> {
  const needsOriginal = !before || !after;
  const original = needsOriginal
    ? await tenantLook(tenantId).then(({ primaryColor, vertical }) => originalLook(primaryColor, getVerticalDescriptor(vertical).accent))
    : null;
  const look = (t: StoredTheme | null) => (t ? themeLook(t.tokens) : original!);
  return lookChanges(look(before), look(after));
}

async function legacyThemeFor(tenantId: string): Promise<StoredTheme> {
  const { primaryColor, vertical } = await tenantLook(tenantId);
  return themeFromLegacy(primaryColor, vertical);
}

/** Whether the plan includes custom_theme — via entitlements only. No plan = no. */
async function canCustomizeTheme(tenantId: string): Promise<boolean> {
  return hasFeature(tenantId, "custom_theme").catch(() => false);
}

/** Throws FeatureNotAvailableError when `theme` edits tokens the plan does not cover. */
async function assertThemeAllowed(tenantId: string, theme: StoredTheme | null): Promise<void> {
  if (!theme) return;
  const { vertical } = await tenantLook(tenantId);
  if (requiresCustomTheme(theme, vertical) && !(await canCustomizeTheme(tenantId))) {
    throw new FeatureNotAvailableError("custom_theme");
  }
}

export async function getThemeState(tenantId: string): Promise<ThemeState> {
  const row = await withTenant(tenantId, (tx) => readRow(tx, tenantId));
  const saved = parseStoredTheme(row?.draft);
  const published = parseStoredTheme(row?.published);
  const target = revertTargetOf(row);
  return {
    draft: saved ?? published ?? (await legacyThemeFor(tenantId)),
    draftSaved: saved !== null,
    published,
    publishedAt: row?.publishedAt ?? null,
    publishedBy: row?.publishedBy ?? null,
    canRevert: target !== null,
    revertTarget: target?.theme ?? null,
    canCustomize: await canCustomizeTheme(tenantId),
  };
}

/** The live theme, or null when the store renders its original look. */
export async function getPublishedTheme(tenantId: string): Promise<StoredTheme | null> {
  const row = await withTenant(tenantId, (tx) => readRow(tx, tenantId));
  return parseStoredTheme(row?.published);
}

/** Validates untrusted draft input into a StoredTheme, or throws InvalidThemeError. */
export function validateThemeDraft(input: ThemeDraftInput): StoredTheme {
  const parsed = parseThemeTokens(input.tokens);
  const fields = parsed.ok ? [] : Object.keys(parsed.errors);
  if (!isPresetId(input.preset)) fields.unshift("preset");
  if (!parsed.ok || fields.length > 0) throw new InvalidThemeError(fields);
  return { v: 1, preset: input.preset as StoredTheme["preset"], tokens: parsed.tokens };
}

async function writeThemeRow(tx: Tx, tenantId: string, values: Partial<Omit<StorefrontThemeRow, "tenantId">>): Promise<void> {
  await tx.insert(storefrontThemes)
    .values({ tenantId, ...values, updatedAt: new Date() })
    .onConflictDoUpdate({ target: storefrontThemes.tenantId, set: { ...values, updatedAt: new Date() } });
}

/** Saves the editor's state as the draft. Not visible to shoppers until published. */
export async function saveThemeDraft(tenantId: string, input: ThemeDraftInput, audit?: AuditActorInput): Promise<StoredTheme> {
  const theme = validateThemeDraft(input);
  await assertThemeAllowed(tenantId, theme);
  await withTenant(tenantId, async (tx) => {
    await writeThemeRow(tx, tenantId, { draft: theme });
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "theme.draft_saved", entityType: "theme", entityId: "storefront",
      summary: `Theme draft saved (${theme.preset})`,
      metadata: { preset: theme.preset, tokens: theme.tokens, roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
  });
  return theme;
}

/** Drops unpublished edits: the draft goes back to the published theme (or the legacy look). */
export async function discardThemeDraft(tenantId: string, audit?: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const row = await readRow(tx, tenantId);
    if (row) await tx.update(storefrontThemes).set({ draft: null, updatedAt: new Date() }).where(eq(storefrontThemes.tenantId, tenantId));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "theme.draft_discarded", entityType: "theme", entityId: "storefront",
      summary: "Unpublished theme changes discarded",
      metadata: { roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
  });
}

/**
 * Makes the draft the live theme. With `input`, that input is validated and
 * saved as the draft first, in the same transaction (what the editor shows is
 * exactly what goes live). What it replaces (possibly the original, pre-theme
 * look) becomes the one-step revert target.
 */
export async function publishTheme(tenantId: string, audit?: AuditActorInput, input?: ThemeDraftInput): Promise<StoredTheme> {
  const given = input ? validateThemeDraft(input) : null;
  return withTenant(tenantId, async (tx) => {
    const row = await lockRow(tx, tenantId, true);
    const draft = given ?? parseStoredTheme(row?.draft);
    if (!draft) throw new NoThemeDraftError();
    // A custom draft saved while the plan had custom_theme cannot go live after a downgrade.
    await assertThemeAllowed(tenantId, draft);
    if (given) {
      await recordAuditEvent(auditCtx(tenantId, audit), {
        action: "theme.draft_saved", entityType: "theme", entityId: "storefront",
        summary: `Theme draft saved (${given.preset})`,
        metadata: { preset: given.preset, tokens: given.tokens, roleKey: audit?.roleKey ?? null },
        actorType: audit?.actorType,
      }, tx);
    }
    const before = parseStoredTheme(row?.published);
    await writeThemeRow(tx, tenantId, {
      draft,
      published: draft,
      previous: { theme: before },
      publishedAt: new Date(),
      publishedBy: audit?.actorUserId ?? null,
    });
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "theme.published", entityType: "theme", entityId: "storefront",
      summary: `Theme published (${draft.preset})`,
      metadata: { before, after: draft, changes: await liveChanges(tenantId, before, draft), roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
    return draft;
  });
}

/** Restores what the last publish replaced; the editor's draft follows it. */
export async function revertPublishedTheme(tenantId: string, audit?: AuditActorInput): Promise<StoredTheme | null> {
  return withTenant(tenantId, async (tx) => {
    const row = await lockRow(tx, tenantId);
    const target = revertTargetOf(row);
    if (!target) throw new NothingToRevertError();
    await assertThemeAllowed(tenantId, target.theme);
    const before = parseStoredTheme(row?.published);
    await tx.update(storefrontThemes).set({
      published: target.theme,
      draft: target.theme,
      previous: null,
      publishedAt: new Date(),
      publishedBy: audit?.actorUserId ?? null,
      updatedAt: new Date(),
    }).where(eq(storefrontThemes.tenantId, tenantId));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "theme.reverted", entityType: "theme", entityId: "storefront",
      summary: target.theme ? `Theme reverted to ${target.theme.preset}` : "Theme reverted to the original look",
      metadata: { before, after: target.theme, changes: await liveChanges(tenantId, before, target.theme), roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
    return target.theme;
  });
}

/**
 * "Reset to Default" (#197): the storefront goes back to the exact rendering
 * it had before themes existed — the legacy code path, in the store's own
 * brand colour — as a publish of its own. What it replaces becomes the
 * one-step revert target, and the editor starts again from the store's own
 * look. Allowed on every plan: it removes a theme rather than adding one.
 */
export async function restoreOriginalLook(tenantId: string, audit?: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const row = await lockRow(tx, tenantId);
    const before = parseStoredTheme(row?.published);
    if (!before) throw new AlreadyOriginalLookError();
    await tx.update(storefrontThemes).set({
      published: null,
      draft: null,
      previous: { theme: before },
      publishedAt: new Date(),
      publishedBy: audit?.actorUserId ?? null,
      updatedAt: new Date(),
    }).where(eq(storefrontThemes.tenantId, tenantId));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "theme.original_restored", entityType: "theme", entityId: "storefront",
      summary: "Storefront returned to its original look",
      metadata: { before, after: null, changes: await liveChanges(tenantId, before, null), roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
  });
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * How many preview links one store may have live at once (open customizer
 * tabs and sessions). Issuing past it drops the oldest — a store cannot grow
 * the table without bound by reloading the customizer.
 */
export const MAX_LIVE_PREVIEW_TOKENS = 10;

/**
 * A fresh link secret for one customizer session's preview iframe. Only its
 * sha-256 is stored; other sessions' links stay valid. Not an audit event:
 * a preview link changes nothing a shopper sees (publish, discard, revert
 * and restore are audited). Issuing also clears the store's expired links.
 */
export async function issueThemePreviewToken(tenantId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);
  await withTenant(tenantId, async (tx) => {
    await tx.delete(storefrontThemePreviewTokens).where(and(
      eq(storefrontThemePreviewTokens.tenantId, tenantId),
      lte(storefrontThemePreviewTokens.expiresAt, new Date()),
    ));
    await tx.insert(storefrontThemePreviewTokens).values({ tenantId, tokenHash: hashToken(token), expiresAt });
    const live = await tx.select({ tokenHash: storefrontThemePreviewTokens.tokenHash })
      .from(storefrontThemePreviewTokens)
      .where(eq(storefrontThemePreviewTokens.tenantId, tenantId))
      .orderBy(desc(storefrontThemePreviewTokens.createdAt), desc(storefrontThemePreviewTokens.expiresAt))
      .offset(MAX_LIVE_PREVIEW_TOKENS);
    if (live.length > 0) {
      await tx.delete(storefrontThemePreviewTokens).where(inArray(storefrontThemePreviewTokens.tokenHash, live.map((r) => r.tokenHash)));
    }
  });
  return { token, expiresAt };
}

/**
 * Extends a live preview link by another full period, keeping its URL (so
 * the iframe is not reloaded). Null when the link is unknown or has already
 * expired — the customizer then shows "preview expired" and issues a new one.
 */
export async function renewThemePreviewToken(tenantId: string, token: string): Promise<{ expiresAt: Date } | null> {
  if (!token || token.length > 200) return null;
  const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);
  const renewed = await withTenant(tenantId, (tx) =>
    tx.update(storefrontThemePreviewTokens).set({ expiresAt }).where(and(
      eq(storefrontThemePreviewTokens.tenantId, tenantId),
      eq(storefrontThemePreviewTokens.tokenHash, hashToken(token)),
      gt(storefrontThemePreviewTokens.expiresAt, new Date()),
    )).returning({ tokenHash: storefrontThemePreviewTokens.tokenHash }));
  return renewed.length > 0 ? { expiresAt } : null;
}

/**
 * The draft to render for a preview request, or null when the token is not
 * one of this store's live preview tokens. Read-only. The lookup is by the
 * token's sha-256, so the comparison never touches the secret itself.
 */
export async function getThemeForPreview(tenantId: string, token: string | null | undefined): Promise<StoredTheme | null> {
  if (!token || token.length > 200) return null;
  const { live, row } = await withTenant(tenantId, async (tx) => {
    const [link] = await tx.select({ tokenHash: storefrontThemePreviewTokens.tokenHash })
      .from(storefrontThemePreviewTokens)
      .where(and(
        eq(storefrontThemePreviewTokens.tenantId, tenantId),
        eq(storefrontThemePreviewTokens.tokenHash, hashToken(token)),
        gt(storefrontThemePreviewTokens.expiresAt, new Date()),
      )).limit(1);
    return { live: Boolean(link), row: link ? await readRow(tx, tenantId) : null };
  });
  if (!live) return null;
  return parseStoredTheme(row?.draft) ?? parseStoredTheme(row?.published) ?? (await legacyThemeFor(tenantId));
}
