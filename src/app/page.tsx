import type { Metadata } from "next";
import { headers } from "next/headers";
import { buildHomeAlternates } from "@/server/seo/metadata";
import { storefrontRequest } from "./_components/storefront/storefront-request";
import { notFound, permanentRedirect } from "next/navigation";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { isTenantServable } from "@/server/tenancy";
import { publishedProductSlugById } from "@/server/seo/slugs";
import { productPath, redirectSearch } from "@/lib/seo/urls";
import { isUuid } from "@/lib/uuid";
import { renderStorefront } from "./_components/storefront/render-storefront";

/** G2: the store home's canonical and language alternates (the rest of its
 *  metadata — name, tagline, logo — comes from the root layout). */
export async function generateMetadata(): Promise<Metadata> {
  const req = await storefrontRequest();
  return req ? buildHomeAlternates(req.origin, req.locale, req.defaultLocale) : {};
}

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const h = await headers();
  const surface = h.get("x-surface");
  const slug = h.get("x-tenant-slug");
  const locale = h.get("x-locale") === "ar" ? "ar" : "en";

  if (surface === "storefront" && slug) {
    const query = await searchParams;
    const one = (k: string) => (typeof query[k] === "string" ? (query[k] as string) : undefined);
    const branch = one("branch");
    const handoff = one("handoff");
    const product = one("product");
    // G2: an old `?product=<id>` link (and the branch picker's hand-off) moves
    // to the product's own URL, keeping the language, branch and campaign
    // parameters — only for a servable store and a product that is a page
    // (published, active category), so an unpublished item's slug never leaks.
    // The tenant read is the request-cached one the layout already made.
    if (product && isUuid(product)) {
      const tenant = await getRequestTenantBySlug(slug);
      const productSlug = tenant && isTenantServable(tenant) ? await publishedProductSlugById(tenant.id, product) : null;
      if (productSlug) permanentRedirect(`${productPath(productSlug)}${redirectSearch(query)}`);
    }
    const req = await storefrontRequest();
    return renderStorefront({ slug, locale, branchId: branch, handoff, origin: req?.origin ?? null });
  }

  // Marketing lives at src/app/(marketing)/[lang]; the proxy rewrites the
  // marketing host's "/" to "/ar", so this route only ever serves storefronts.
  notFound();
}
