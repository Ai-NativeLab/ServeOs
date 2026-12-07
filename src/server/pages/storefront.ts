import { cache } from "react";
import { getPageDraft, getPublishedHome, getPublishedPage, listFooterPages, type FooterPage, type ServedPage } from "./service";
import { HOME_SLUG, type PageDocument } from "./sections";

/** How the theme resolution classified the request (`resolveStorefrontTheme`). */
export type PreviewStatus = "live" | "preview" | "expired";

/**
 * The home section layout a storefront request renders: the draft on a
 * verified preview link (the theme customizer's tokens), else the published
 * layout, else null — the home page exactly as it was before sections. A
 * failed read degrades to null rather than taking the storefront down.
 */
export async function resolveHomeLayout(tenantId: string, status: PreviewStatus): Promise<PageDocument | null> {
  try {
    if (status === "preview") {
      const draft = await getPageDraft(tenantId, HOME_SLUG);
      if (draft) return draft.doc;
    }
    return await getPublishedHome(tenantId);
  } catch (error) {
    console.error("storefront home layout read failed", { tenantId, error });
    return null;
  }
}

/** A policy or custom page for a storefront request (draft on a verified preview); null = 404. */
export async function resolveStorefrontPage(tenantId: string, slug: string, status: PreviewStatus): Promise<ServedPage | null> {
  try {
    if (status === "preview") {
      const draft = await getPageDraft(tenantId, slug);
      if (draft && draft.kind !== "home") return draft;
    }
    return await getPublishedPage(tenantId, slug);
  } catch (error) {
    console.error("storefront page read failed", { tenantId, slug, error });
    return null;
  }
}

/** Published pages for the footer, read once per request; a failure lists none. */
export const getRequestFooterPages: (tenantId: string) => Promise<FooterPage[]> = cache(async (tenantId: string) => {
  try {
    return await listFooterPages(tenantId);
  } catch (error) {
    console.error("storefront footer pages read failed", { tenantId, error });
    return [];
  }
});
