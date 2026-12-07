import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { buildItemMetadata } from "@/server/seo/metadata";
import { breadcrumbJsonLd } from "@/lib/seo/json-ld";
import { loadCategoryPage } from "@/server/seo/pages";
import { categoryPath, redirectSearch } from "@/lib/seo/urls";
import { renderStorefront } from "@/app/_components/storefront/render-storefront";
import { storefrontRequest } from "@/app/_components/storefront/storefront-request";

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const req = await storefrontRequest();
  if (!req) return {};
  const page = await loadCategoryPage(req.tenant.id, (await params).slug);
  if (page.status !== "ok") return {};
  const { category: c, products } = page.item;
  return buildItemMetadata({
    kind: "category", locale: req.locale, defaultLocale: req.defaultLocale, origin: req.origin, path: categoryPath(c.slug),
    storeName: req.tenant.name, storeLogo: req.tenant.logoUrl,
    name: { en: c.nameEn, ar: c.nameAr }, description: { en: c.descriptionEn, ar: c.descriptionAr },
    seoTitle: { en: c.seoTitleEn, ar: c.seoTitleAr }, seoDescription: { en: c.seoDescriptionEn, ar: c.seoDescriptionAr },
    // The category's own image, else its first product's.
    image: c.imageUrl ?? products.find((p) => p.imageUrl)?.imageUrl ?? null,
  });
}

/** G2: a category's own URL — the storefront narrowed to that category. */
export default async function CategoryPage({ params, searchParams }: Props) {
  const req = await storefrontRequest();
  if (!req) notFound();
  const [{ slug }, query] = await Promise.all([params, searchParams]);
  const branch = typeof query.branch === "string" ? query.branch : undefined;
  const page = await loadCategoryPage(req.tenant.id, slug);
  if (page.status === "redirect") {
    // The language, branch and campaign parameters survive the move.
    permanentRedirect(`${categoryPath(page.slug)}${redirectSearch(query)}`);
  }
  if (page.status === "missing") notFound();
  const { category } = page.item;
  return renderStorefront({
    slug: req.slug, locale: req.locale, branchId: branch, origin: req.origin, focus: { categoryId: category.id },
    structuredData: [breadcrumbJsonLd([
      { name: req.tenant.name, url: `${req.origin}/` },
      { name: (req.locale === "ar" ? category.nameAr : category.nameEn) || category.nameEn, url: `${req.origin}${categoryPath(category.slug)}` },
    ])],
  });
}
