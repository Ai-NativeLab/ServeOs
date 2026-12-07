import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { buildItemMetadata, socialImage } from "@/server/seo/metadata";
import { breadcrumbJsonLd, productOfferData } from "@/lib/seo/json-ld";
import { categoryPath, productPath, redirectSearch } from "@/lib/seo/urls";
import { loadProductPage } from "@/server/seo/pages";
import { renderStorefront } from "@/app/_components/storefront/render-storefront";
import { storefrontRequest } from "@/app/_components/storefront/storefront-request";

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const req = await storefrontRequest();
  if (!req) return {};
  const page = await loadProductPage(req.tenant.id, (await params).slug);
  if (page.status !== "ok") return {};
  const { product: p } = page.item;
  return buildItemMetadata({
    kind: "product", locale: req.locale, defaultLocale: req.defaultLocale, origin: req.origin, path: productPath(p.slug),
    storeName: req.tenant.name, storeLogo: req.tenant.logoUrl,
    name: { en: p.nameEn, ar: p.nameAr }, description: { en: p.descriptionEn, ar: p.descriptionAr },
    seoTitle: { en: p.seoTitleEn, ar: p.seoTitleAr }, seoDescription: { en: p.seoDescriptionEn, ar: p.seoDescriptionAr },
    image: p.imageUrl,
    // A prescription-only medicine is not advertised: no price in its preview.
    ...(p.requiresPrescription ? {} : { price: { amount: Number(p.basePrice), currency: req.tenant.currency } }),
  });
}

/** G2: a product's own URL — the storefront at its category, its sheet open. */
export default async function ProductPage({ params, searchParams }: Props) {
  const req = await storefrontRequest();
  if (!req) notFound();
  const [{ slug }, query] = await Promise.all([params, searchParams]);
  const branch = typeof query.branch === "string" ? query.branch : undefined;
  const page = await loadProductPage(req.tenant.id, slug);
  if (page.status === "redirect") {
    // The language, branch and campaign parameters survive the move.
    permanentRedirect(`${productPath(page.slug)}${redirectSearch(query)}`);
  }
  if (page.status === "missing") notFound();
  const { product, category } = page.item;
  const ar = req.locale === "ar";
  const name = (ar ? product.nameAr : product.nameEn) || product.nameEn;
  const url = `${req.origin}${productPath(product.slug)}`;
  const offer = productOfferData({
    name, description: (ar ? product.descriptionAr : product.descriptionEn) || product.descriptionEn,
    url, image: socialImage([product.imageUrl], process.env.SUPABASE_URL),
    price: Number(product.basePrice), currency: req.tenant.currency,
    inStock: !product.trackStock || (product.stockQuantity ?? 0) > 0,
    brand: product.brand, sku: product.sku, storeName: req.tenant.name,
    requiresPrescription: product.requiresPrescription,
  });
  const storefront = await renderStorefront({
    slug: req.slug, locale: req.locale, branchId: branch, origin: req.origin,
    focus: { categoryId: product.categoryId, productId: product.id },
    structuredData: [
      // Product / Offer data only for what may be advertised (not prescription-only).
      ...(offer ? [offer] : []),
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
          cannot emit); React hoists these into <head>. Not for a
          prescription-only medicine. */}
      {offer && <meta property="product:price:amount" content={Number(product.basePrice).toFixed(2)} />}
      {offer && <meta property="product:price:currency" content={req.tenant.currency} />}
      {storefront}
    </>
  );
}
