/**
 * schema.org structured data for storefront pages (G2, S11).
 *
 * Serialised with `serializeJsonLd`, which escapes every character that could
 * end the `<script type="application/ld+json">` element or the HTML parser's
 * idea of it — `<`, `>`, `&` — plus U+2028/U+2029, as `\uXXXX`. Next's JSON-LD
 * guide escapes `<`; the rest is belt and braces, since every string here is
 * tenant text.
 */
export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export type JsonLd = Record<string, unknown>;

export function productJsonLd(p: {
  name: string;
  description: string | null;
  url: string;
  image: string | null;
  price: number;
  currency: string;
  inStock: boolean;
  brand: string | null;
  sku: string | null;
  storeName: string;
}): JsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: p.name,
    ...(p.description ? { description: p.description } : {}),
    ...(p.image ? { image: [p.image] } : {}),
    ...(p.brand ? { brand: { "@type": "Brand", name: p.brand } } : {}),
    ...(p.sku ? { sku: p.sku } : {}),
    url: p.url,
    offers: {
      "@type": "Offer",
      url: p.url,
      price: p.price.toFixed(2),
      priceCurrency: p.currency,
      availability: p.inStock ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
      seller: { "@type": "Organization", name: p.storeName },
    },
  };
}

/**
 * A product page's Product / Offer data, or none for a prescription-only
 * medicine: those are not advertised (no rich result, no offer, no price in
 * link previews), and they are left out of the sitemap as well (S11).
 */
export function productOfferData(p: Parameters<typeof productJsonLd>[0] & { requiresPrescription: boolean }): JsonLd | null {
  if (p.requiresPrescription) return null;
  const { requiresPrescription: _rx, ...rest } = p;
  void _rx;
  return productJsonLd(rest);
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function businessJsonLd(b: {
  vertical: string;
  name: string;
  description: string | null;
  url: string;
  logo: string | null;
  image: string | null;
  telephone: string | null;
  address: string | null;
  country: string;
  cuisine: string | null;
  currency: string;
  openingHours: { day: number; open: string; close: string; closed: boolean }[];
}): JsonLd {
  const restaurant = b.vertical === "restaurant";
  const hours = b.openingHours
    .filter((h) => !h.closed && /^\d{2}:\d{2}$/.test(h.open) && /^\d{2}:\d{2}$/.test(h.close) && DAY_NAMES[h.day])
    .map((h) => ({ "@type": "OpeningHoursSpecification", dayOfWeek: `https://schema.org/${DAY_NAMES[h.day]}`, opens: h.open, closes: h.close }));
  return {
    "@context": "https://schema.org",
    // A restaurant is a FoodEstablishment; every other vertical a Store (both LocalBusiness).
    "@type": restaurant ? "Restaurant" : "Store",
    name: b.name,
    url: b.url,
    ...(b.description ? { description: b.description } : {}),
    ...(b.logo ? { logo: b.logo } : {}),
    ...(b.image ?? b.logo ? { image: b.image ?? b.logo } : {}),
    ...(b.telephone ? { telephone: b.telephone } : {}),
    ...(b.address ? { address: { "@type": "PostalAddress", streetAddress: b.address, addressCountry: b.country } } : {}),
    ...(hours.length ? { openingHoursSpecification: hours } : {}),
    currenciesAccepted: b.currency,
    ...(restaurant ? { hasMenu: b.url, ...(b.cuisine ? { servesCuisine: b.cuisine } : {}) } : {}),
  };
}

export function breadcrumbJsonLd(items: { name: string; url: string }[]): JsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((it, i) => ({ "@type": "ListItem", position: i + 1, name: it.name, item: it.url })),
  };
}
