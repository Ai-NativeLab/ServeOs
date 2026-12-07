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

export type StorefrontThemeResolution = {
  theme: StoredTheme | null;
  /**
   * `live`: a shopper's request — the published theme.
   * `preview`: the request carries one of this store's live preview tokens —
   * the draft. `expired`: it carries a token that is expired or unknown — the
   * published theme, and the page shows the customizer a "preview expired"
   * state instead of silently passing the live look off as the draft.
   */
  status: "live" | "preview" | "expired";
};

/**
 * The theme this storefront request renders. Read once per request: the
 * root layout (for <body>, via the proxy's `x-theme-preview`) and the page
 * both call it with the same arguments, and React `cache()` shares the read.
 */
export const resolveStorefrontTheme: (tenantId: string, previewToken: string | null) => Promise<StorefrontThemeResolution> = cache(
  async (tenantId: string, previewToken: string | null): Promise<StorefrontThemeResolution> => {
    if (previewToken) {
      const draft = await getThemeForPreview(tenantId, previewToken).catch(() => null);
      if (draft) return { theme: draft, status: "preview" };
      return { theme: await getRequestPublishedTheme(tenantId), status: "expired" };
    }
    return { theme: await getRequestPublishedTheme(tenantId), status: "live" };
  },
);
