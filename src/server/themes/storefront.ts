import { cache } from "react";
import { getPublishedTheme, getThemeForPreview } from "./service";
import type { StoredTheme } from "./tokens";

/**
 * The storefront's published theme, read once per request (the root layout
 * and the page both need it — React `cache()` shares one read, as
 * `getRequestTenantBySlug` does for the tenant).
 *
 * A failed read degrades to null — the store's pre-theme look — rather than
 * taking the storefront down over its colours.
 */
export const getRequestPublishedTheme: (tenantId: string) => Promise<StoredTheme | null> = cache(
  async (tenantId: string) => {
    try {
      return await getPublishedTheme(tenantId);
    } catch (error) {
      console.error("storefront theme read failed", { tenantId, error });
      return null;
    }
  },
);

/**
 * The theme this storefront request renders: the merchant's draft when the
 * request carries this store's live preview token, otherwise the published
 * theme. `preview` is true only for a valid token.
 */
export async function resolveStorefrontTheme(
  tenantId: string,
  previewToken: string | undefined,
): Promise<{ theme: StoredTheme | null; preview: boolean }> {
  if (previewToken) {
    const draft = await getThemeForPreview(tenantId, previewToken).catch(() => null);
    if (draft) return { theme: draft, preview: true };
  }
  return { theme: await getRequestPublishedTheme(tenantId), preview: false };
}
