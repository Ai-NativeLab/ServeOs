import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { buildItemMetadata, socialImage } from "@/server/seo/metadata";
import { breadcrumbJsonLd, productOfferData } from "@/lib/seo/json-ld";
import { categoryPath, productPath, redirectSearch } from "@/lib/seo/urls";
import { loadProductPage } from "@/server/seo/pages";
import { loadProductPageOffer } from "@/server/seo/product-offer";
import { VARIANT_PARAM } from "@/lib/storefront-price";
import { currencyDecimals } from "@/lib/feeds/format";
import { renderStorefront } from "@/app/_components/storefront/render-storefront";
import { storefrontRequest } from "@/app/_components/storefront/storefront-request";

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

/** `?variant=<id>`: a feed item's link opens the page with that variant chosen. */
const requestedVariant = (query: Record<string, string | string[] | undefined>) => {
  const v = query[VARIANT_PARAM];
  return typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null;
};

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const req = await storefrontRequest();
  if (!req) return {};
  const page = await loadProductPage(req.tenant.id, (await params).slug);
  if (page.status !== "ok") return {};
  const { product: p } = page.item;
  const shown = await loadProductPageOffer(req.tenant.id, p, requestedVariant(await searchParams));
  return buildItemMetadata({
    kind: "product", locale: req.locale, defaultLocale: req.defaultLocale, origin: req.origin, path: productPath(p.slug),
    storeName: req.tenant.name, storeLogo: req.tenant.logoUrl,
    name: { en: p.nameEn, ar: p.nameAr }, description: { en: p.descriptionEn, ar: p.descriptionAr },
    seoTitle: { en: p.seoTitleEn, ar: p.seoTitleAr }, seoDescription: { en: p.seoDescriptionEn, ar: p.seoDescriptionAr },
    image: p.imageUrl,
    // A prescription-only medicine is not advertised: no price in its preview.
    // The price the page shows (S8): the chosen variant's, or the product's.
    ...(p.requiresPrescription ? {} : { price: { amount: shown.price, currency: req.tenant.currency } }),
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
  const shown = await loadProductPageOffer(req.tenant.id, product, requestedVariant(query));
  const ar = req.locale === "ar";
  const name = (ar ? product.nameAr : product.nameEn) || product.nameEn;
  const url = `${req.origin}${productPath(product.slug)}`;
  const offer = productOfferData({
    name, description: (ar ? product.descriptionAr : product.descriptionEn) || product.descriptionEn,
    url, image: socialImage([product.imageUrl], process.env.SUPABASE_URL),
    // The price and stock the page shows — the same the catalog feeds list.
    price: shown.price, currency: req.tenant.currency,
    inStock: shown.inStock,
    brand: product.brand, sku: product.sku, storeName: req.tenant.name,
    requiresPrescription: product.requiresPrescription,
  });
  const storefront = await renderStorefront({
    slug: req.slug, locale: req.locale, branchId: branch, origin: req.origin,
    focus: { categoryId: product.categoryId, productId: product.id, ...(shown.variantId ? { variantId: shown.variantId } : {}) },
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
      {offer && <meta property="product:price:amount" content={shown.price.toFixed(currencyDecimals(req.tenant.currency))} />}
      {offer && <meta property="product:price:currency" content={req.tenant.currency} />}
      {storefront}
    </>
  );
}
