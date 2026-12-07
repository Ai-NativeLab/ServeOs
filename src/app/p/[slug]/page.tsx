import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { buildItemMetadata, socialImage } from "@/server/seo/metadata";
import { breadcrumbJsonLd, productJsonLd } from "@/lib/seo/json-ld";
import { categoryPath } from "@/lib/seo/urls";
import { loadProductPage } from "@/server/seo/pages";
import { productPath } from "@/lib/seo/urls";
import { renderStorefront } from "@/app/_components/storefront/render-storefront";
import { storefrontRequest } from "@/app/_components/storefront/storefront-request";

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ branch?: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const req = await storefrontRequest();
  if (!req) return {};
  const page = await loadProductPage(req.tenant.id, (await params).slug);
  if (page.status !== "ok") return {};
  const { product: p } = page.item;
  return buildItemMetadata({
    kind: "product", locale: req.locale, origin: req.origin, path: productPath(p.slug),
    storeName: req.tenant.name, storeLogo: req.tenant.logoUrl,
    name: { en: p.nameEn, ar: p.nameAr }, description: { en: p.descriptionEn, ar: p.descriptionAr },
    seoTitle: { en: p.seoTitleEn, ar: p.seoTitleAr }, seoDescription: { en: p.seoDescriptionEn, ar: p.seoDescriptionAr },
    image: p.imageUrl, price: { amount: Number(p.basePrice), currency: req.tenant.currency },
  });
}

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
  const { product, category } = page.item;
  const ar = req.locale === "ar";
  const name = (ar ? product.nameAr : product.nameEn) || product.nameEn;
  const url = `${req.origin}${productPath(product.slug)}`;
  const storefront = await renderStorefront({
    slug: req.slug, locale: req.locale, branchId: branch, origin: req.origin,
    focus: { categoryId: product.categoryId, productId: product.id },
    structuredData: [
      productJsonLd({
        name, description: (ar ? product.descriptionAr : product.descriptionEn) || product.descriptionEn,
        url, image: socialImage([product.imageUrl], process.env.SUPABASE_URL),
        price: Number(product.basePrice), currency: req.tenant.currency,
        inStock: !product.trackStock || (product.stockQuantity ?? 0) > 0,
        brand: product.brand, sku: product.sku, storeName: req.tenant.name,
      }),
      breadcrumbJsonLd([
        { name: req.tenant.name, url: `${req.origin}/` },
        { name: (ar ? category.nameAr : category.nameEn) || category.nameEn, url: `${req.origin}${categoryPath(category.slug)}` },
        { name, url },
      ]),
    ],
  });
  return (
    <>
      {/* OpenGraph product price (property=, which the Metadata API's `other`
          cannot emit); React hoists these into <head>. */}
      <meta property="product:price:amount" content={Number(product.basePrice).toFixed(2)} />
      <meta property="product:price:currency" content={req.tenant.currency} />
      {storefront}
    </>
  );
}
