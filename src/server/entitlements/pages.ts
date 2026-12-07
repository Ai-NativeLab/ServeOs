import { hasFeature } from "./service";

/** How many custom pages a store with the feature may have. */
export const MAX_CUSTOM_PAGES = 20;

export type PageEntitlements = {
  /** Arranging the home page from sections — every plan. */
  homeSections: boolean;
  /** The five policy pages (about, returns, delivery, privacy, terms) — every plan. */
  policyPages: boolean;
  /** Merchant-made pages at /pages/<slug>. */
  customPages: boolean;
  maxCustomPages: number;
};

/**
 * Which page features a store's plan includes (#238) — the only place this is
 * decided.
 *
 * - Home sections and policy pages: every plan, Free included. Policies are
 *   trust and legal content; paywalling them would push stores to trade
 *   without them, and the home layout is the storefront's basic shape.
 * - Custom pages: the plans with `custom_theme` (Starter, Growth,
 *   Professional), up to MAX_CUSTOM_PAGES. Mapped onto that existing feature
 *   rather than a new key, so no plan row in production has to be rewritten.
 * - No plan (or a failed plan read): no custom pages.
 */
export async function getPageEntitlements(tenantId: string): Promise<PageEntitlements> {
  const customPages = await hasFeature(tenantId, "custom_theme").catch(() => false);
  return { homeSections: true, policyPages: true, customPages, maxCustomPages: customPages ? MAX_CUSTOM_PAGES : 0 };
}
