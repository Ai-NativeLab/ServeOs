"use server";
import { revalidatePath } from "next/cache";
import { requireStorefrontDesignPermission } from "../theme-permission";
import { actionAudit } from "@/server/audit/action-context";
import {
  createLandingPage, saveLandingDraft, publishLanding, revertLanding, unpublishLanding, duplicateLanding, getLandingForEditor,
} from "@/server/landing";
import { issueThemePreviewToken } from "@/server/themes";
import { buildTenantUrl } from "@/lib/urls";
import { DomainError } from "@/shared/errors";

export type LandingActionResult = { ok: true } | { error: string };

/**
 * Landing page editor actions (#239): each re-checks `storefront:design`,
 * passes the signed-in actor to the audited service and answers a domain
 * refusal with its message.
 */
async function run(fn: (tenantId: string, audit: Awaited<ReturnType<typeof actionAudit>>) => Promise<unknown>): Promise<LandingActionResult> {
  const ctx = await requireStorefrontDesignPermission();
  try {
    await fn(ctx.tenantId, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
  revalidatePath("/dashboard/settings/landing", "layout");
  return { ok: true };
}

async function withId(fn: (tenantId: string, audit: Awaited<ReturnType<typeof actionAudit>>) => Promise<string>): Promise<{ id: string } | { error: string }> {
  const ctx = await requireStorefrontDesignPermission();
  try {
    const id = await fn(ctx.tenantId, await actionAudit(ctx));
    revalidatePath("/dashboard/settings/landing", "layout");
    return { id };
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}

/** A new landing page for one of the store's products. */
export async function createLandingAction(input: { productId: string; slug: string }): Promise<{ id: string } | { error: string }> {
  return withId((tenantId, audit) => createLandingPage(tenantId, {
    productId: String(input?.productId ?? ""), slug: String(input?.slug ?? ""),
  }, audit));
}

export async function duplicateLandingAction(id: string): Promise<{ id: string } | { error: string }> {
  return withId((tenantId, audit) => duplicateLanding(tenantId, id, audit));
}

export async function saveLandingDraftAction(id: string, doc: unknown): Promise<LandingActionResult> {
  return run((tenantId, audit) => saveLandingDraft(tenantId, id, doc, audit));
}

export async function publishLandingAction(id: string, doc: unknown): Promise<LandingActionResult> {
  return run((tenantId, audit) => publishLanding(tenantId, id, audit, doc));
}

export async function revertLandingAction(id: string): Promise<LandingActionResult> {
  return run((tenantId, audit) => revertLanding(tenantId, id, audit));
}

export async function unpublishLandingAction(id: string): Promise<LandingActionResult> {
  return run((tenantId, audit) => unpublishLanding(tenantId, id, audit));
}

/** A preview link to /lp/<slug> on the store's host — the theme customizer's preview tokens, as store pages use. */
export async function issueLandingPreviewLinkAction(id: string): Promise<{ url: string; origin: string; expiresAt: string }> {
  const ctx = await requireStorefrontDesignPermission();
  const page = await getLandingForEditor(ctx.tenantId, id);
  const { token, expiresAt } = await issueThemePreviewToken(ctx.tenantId);
  const url = buildTenantUrl(ctx.tenant.slug, `/lp/${encodeURIComponent(page.slug)}?themePreview=${encodeURIComponent(token)}&pagesPreview=1`);
  return { url, origin: new URL(url).origin, expiresAt: expiresAt.toISOString() };
}
