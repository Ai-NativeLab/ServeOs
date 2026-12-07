import { headers } from "next/headers";
import { notFound, permanentRedirect } from "next/navigation";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { productSlugById } from "@/server/seo/slugs";
import { productPath } from "@/lib/seo/urls";
import { isUuid } from "@/lib/uuid";
import { renderStorefront } from "./_components/storefront/render-storefront";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ branch?: string; handoff?: string; product?: string }>;
}) {
  const h = await headers();
  const surface = h.get("x-surface");
  const slug = h.get("x-tenant-slug");
  const locale = h.get("x-locale") === "ar" ? "ar" : "en";

  if (surface === "storefront" && slug) {
    const { branch, handoff, product } = await searchParams;
    // G2: an old `?product=<id>` link (and the branch picker's hand-off) moves
    // to the product's own URL, keeping the chosen branch.
    if (product && isUuid(product)) {
      const tenant = await getRequestTenantBySlug(slug);
      const productSlug = tenant ? await productSlugById(tenant.id, product) : null;
      if (productSlug) {
        permanentRedirect(`${productPath(productSlug)}${branch ? `?branch=${encodeURIComponent(branch)}` : ""}`);
      }
    }
    return renderStorefront({ slug, locale, branchId: branch, handoff });
  }

  // Marketing lives at src/app/(marketing)/[lang]; the proxy rewrites the
  // marketing host's "/" to "/ar", so this route only ever serves storefronts.
  notFound();
}
