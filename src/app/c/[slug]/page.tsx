import { notFound, permanentRedirect } from "next/navigation";
import { loadCategoryPage } from "@/server/seo/pages";
import { categoryPath } from "@/lib/seo/urls";
import { renderStorefront } from "@/app/_components/storefront/render-storefront";
import { storefrontRequest } from "@/app/_components/storefront/storefront-request";

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ branch?: string }> };

/** G2: a category's own URL — the storefront narrowed to that category. */
export default async function CategoryPage({ params, searchParams }: Props) {
  const req = await storefrontRequest();
  if (!req) notFound();
  const [{ slug }, { branch }] = await Promise.all([params, searchParams]);
  const page = await loadCategoryPage(req.tenant.id, slug);
  if (page.status === "redirect") {
    permanentRedirect(`${categoryPath(page.slug)}${branch ? `?branch=${encodeURIComponent(branch)}` : ""}`);
  }
  if (page.status === "missing") notFound();
  return renderStorefront({
    slug: req.slug, locale: req.locale, branchId: branch, focus: { categoryId: page.item.category.id },
  });
}
