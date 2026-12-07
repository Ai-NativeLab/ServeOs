"use server";
import { revalidatePath } from "next/cache";
import { requireStorefrontDesignPermission } from "../theme-permission";
import { actionAudit } from "@/server/audit/action-context";
import {
  ensureHomePage, ensurePolicyPage, savePageDraft, publishPage, discardPageDraft, revertPage, unpublishPage,
  getPageForEditor, POLICY_SLUGS, storePagePath, InvalidPageSlugError, createCustomPage, deleteCustomPage, type PolicySlug,
} from "@/server/pages";
import { issueThemePreviewToken } from "@/server/themes";
import { buildTenantUrl } from "@/lib/urls";
import { DomainError } from "@/shared/errors";

export type PageActionResult = { ok: true } | { error: string };

/**
 * Every page-editor action re-checks `storefront:design` (never trusting the
 * page), passes the signed-in actor to the audited service, and answers a
 * domain refusal with its message instead of throwing — anything else is a
 * bug and reaches the error boundary.
 */
async function run(fn: (tenantId: string, audit: Awaited<ReturnType<typeof actionAudit>>) => Promise<unknown>): Promise<PageActionResult> {
  const ctx = await requireStorefrontDesignPermission();
  try {
    await fn(ctx.tenantId, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
  revalidatePath("/dashboard/settings/pages", "layout");
  return { ok: true };
}

/** Opens (creating on first use) the home page or a policy page; returns its id for the editor. */
export async function openPageAction(target: string): Promise<{ id: string } | { error: string }> {
  const ctx = await requireStorefrontDesignPermission();
  const audit = await actionAudit(ctx);
  try {
    if (target === "home") return { id: await ensureHomePage(ctx.tenantId, audit) };
    if ((POLICY_SLUGS as readonly string[]).includes(target)) {
      return { id: await ensurePolicyPage(ctx.tenantId, target as PolicySlug, audit) };
    }
    throw new InvalidPageSlugError(String(target));
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}

/** A new custom page at /pages/<slug>, titled in both languages; returns its id for the editor. */
export async function createCustomPageAction(input: { slug: string; titleEn: string; titleAr: string }): Promise<{ id: string } | { error: string }> {
  const ctx = await requireStorefrontDesignPermission();
  try {
    const id = await createCustomPage(ctx.tenantId, {
      slug: String(input?.slug ?? ""), titleEn: String(input?.titleEn ?? ""), titleAr: String(input?.titleAr ?? ""),
    }, await actionAudit(ctx));
    revalidatePath("/dashboard/settings/pages", "layout");
    return { id };
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}

export async function deleteCustomPageAction(id: string): Promise<PageActionResult> {
  return run((tenantId, audit) => deleteCustomPage(tenantId, id, audit));
}

export async function savePageDraftAction(id: string, doc: unknown): Promise<PageActionResult> {
  return run((tenantId, audit) => savePageDraft(tenantId, id, doc, audit));
}

/** Publishes what the editor shows: saved as the draft and made live in one transaction. */
export async function publishPageAction(id: string, doc: unknown): Promise<PageActionResult> {
  return run((tenantId, audit) => publishPage(tenantId, id, audit, doc));
}

export async function discardPageDraftAction(id: string): Promise<PageActionResult> {
  return run((tenantId, audit) => discardPageDraft(tenantId, id, audit));
}

export async function revertPageAction(id: string): Promise<PageActionResult> {
  return run((tenantId, audit) => revertPage(tenantId, id, audit));
}

export async function unpublishPageAction(id: string): Promise<PageActionResult> {
  return run((tenantId, audit) => unpublishPage(tenantId, id, audit));
}

/**
 * A preview link for this editor session — the theme customizer's own
 * preview tokens, so one mechanism verifies every storefront preview. The
 * page renders its saved draft there; `pagesPreview=1` only picks the banner
 * wording. Renewal reuses `renewThemePreviewLinkAction`. Not audited (nothing
 * a shopper sees changes).
 */
export async function issuePagePreviewLinkAction(id: string): Promise<{ url: string; origin: string; expiresAt: string }> {
  const ctx = await requireStorefrontDesignPermission();
  const page = await getPageForEditor(ctx.tenantId, id);
  const { token, expiresAt } = await issueThemePreviewToken(ctx.tenantId);
  const path = page.kind === "home" ? "/" : storePagePath(page.slug);
  const url = buildTenantUrl(ctx.tenant.slug, `${path}?themePreview=${encodeURIComponent(token)}&pagesPreview=1`);
  return { url, origin: new URL(url).origin, expiresAt: expiresAt.toISOString() };
}
