"use server";
import { revalidatePath } from "next/cache";
import { requireStorefrontDesignPermission } from "../theme-permission";
import { actionAudit } from "@/server/audit/action-context";
import {
  saveThemeDraft, publishTheme, discardThemeDraft, revertPublishedTheme, restoreOriginalLook, issueThemePreviewToken,
  type ThemeDraftInput,
} from "@/server/themes";
import { buildTenantUrl } from "@/lib/urls";
import { DomainError } from "@/shared/errors";

export type ThemeActionResult = { ok: true } | { error: string };

/**
 * Every customizer action re-checks `storefront:design` (never trusting the
 * page), passes the signed-in actor to the audited service, and answers a
 * domain refusal (invalid token, plan feature, nothing to revert) with its
 * message instead of throwing — anything else is a bug and reaches the
 * error boundary.
 */
async function run(fn: (tenantId: string, audit: Awaited<ReturnType<typeof actionAudit>>) => Promise<unknown>): Promise<ThemeActionResult> {
  const ctx = await requireStorefrontDesignPermission();
  try {
    await fn(ctx.tenantId, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
  revalidatePath("/dashboard/settings/theme");
  return { ok: true };
}

export async function saveThemeDraftAction(input: ThemeDraftInput): Promise<ThemeActionResult> {
  return run((tenantId, audit) => saveThemeDraft(tenantId, input, audit));
}

/** Publishes what the editor shows: saves it as the draft, then makes it live. */
export async function publishThemeAction(input: ThemeDraftInput): Promise<ThemeActionResult> {
  return run(async (tenantId, audit) => {
    await saveThemeDraft(tenantId, input, audit);
    await publishTheme(tenantId, audit);
  });
}

export async function discardThemeDraftAction(): Promise<ThemeActionResult> {
  return run((tenantId, audit) => discardThemeDraft(tenantId, audit));
}

export async function revertThemeAction(): Promise<ThemeActionResult> {
  return run((tenantId, audit) => revertPublishedTheme(tenantId, audit));
}

/** "Return to original look": the pre-theme storefront goes live again (revertible). */
export async function restoreOriginalLookAction(): Promise<ThemeActionResult> {
  return run((tenantId, audit) => restoreOriginalLook(tenantId, audit));
}

/**
 * A fresh preview link to the store's own storefront host. The iframe loads
 * it; the token opens the saved draft there for an hour.
 */
export async function issueThemePreviewLinkAction(): Promise<{ url: string; origin: string }> {
  const ctx = await requireStorefrontDesignPermission();
  const { token } = await issueThemePreviewToken(ctx.tenantId, await actionAudit(ctx));
  const url = buildTenantUrl(ctx.tenant.slug, `/?themePreview=${encodeURIComponent(token)}`);
  return { url, origin: new URL(url).origin };
}
