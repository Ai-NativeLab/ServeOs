import { notFound, permanentRedirect } from "next/navigation";
import { loadProductPage } from "@/server/seo/pages";
import { productPath } from "@/lib/seo/urls";
import { renderStorefront } from "@/app/_components/storefront/render-storefront";
import { storefrontRequest } from "@/app/_components/storefront/storefront-request";

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ branch?: string }> };

/** G2: a product's own URL — the storefront at its category, its sheet open. */
export default async function ProductPage({ params, searchParams }: Props) {
  const req = await storefrontRequest();
  if (!req) notFound();
  const [{ slug }, { branch }] = await Promise.all([params, searchParams]);
  const page = await loadProductPage(req.tenant.id, slug);
  if (page.status === "redirect") {
    permanentRedirect(`${productPath(page.slug)}${branch ? `?branch=${encodeURIComponent(branch)}` : ""}`);
  }
  if (page.status === "missing") notFound();
  const { product } = page.item;
  return renderStorefront({
    slug: req.slug, locale: req.locale, branchId: branch,
    focus: { categoryId: product.categoryId, productId: product.id },
  });
}
