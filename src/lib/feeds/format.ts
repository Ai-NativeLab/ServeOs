/**
 * Catalog feed formats (S8, spec `docs/moai/specs/2026-12-08-product-feeds-design.md`). Pure.
 *
 * Meta and Google read RSS 2.0 with the Google `g:` namespace (Meta's own RSS
 * example declares it; Google ignores an attribute without the prefix). TikTok
 * reads a CSV whose id column is `sku_id`. Availability is spelled per vendor.
 */
export const FEED_VENDORS = ["meta", "google", "tiktok"] as const;
export type FeedVendor = (typeof FEED_VENDORS)[number];

export const FEED_FILES: Record<FeedVendor, string> = { meta: "meta.xml", google: "google.xml", tiktok: "tiktok.csv" };

export function vendorForFile(file: string): FeedVendor | null {
  return FEED_VENDORS.find((v) => FEED_FILES[v] === file) ?? null;
}

export const FEED_CONTENT_TYPES: Record<FeedVendor, string> = {
  meta: "application/xml; charset=utf-8",
  google: "application/xml; charset=utf-8",
  tiktok: "text/csv; charset=utf-8",
};

/** The strictest documented length per field across the three vendors
 *  (Google: id 50, title 150, description 5,000, brand 70). `productType` is
 *  kept under Meta's 1,000. */
export const FEED_LIMITS = { id: 50, title: 150, description: 5000, brand: 70, productType: 750 } as const;

/** One line of a feed, already in the store's feed language. */
export type FeedItem = {
  id: string;
  title: string;
  description: string;
  available: boolean;
  /** `100.00 EGP` — see `feedPrice`. */
  price: string;
  /** No sale price exists on this base; the slot is here for the price package. */
  salePrice: string | null;
  link: string;
  imageLink: string;
  brand: string;
  /** The store category name (the item's product category). */
  productType: string;
  /** The parent product id on every variant item; null otherwise. */
  itemGroupId: string | null;
};

/** Amount with two decimals, a space and the ISO 4217 code (all three vendors). */
export function feedPrice(amount: number, currency: string): string {
  const rounded = Math.round((amount + Number.EPSILON) * 100) / 100;
  return `${rounded.toFixed(2)} ${currency.toUpperCase()}`;
}

/** Cut to `max` code points (never splitting a surrogate pair). */
export function cut(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join("");
}

// XML 1.0 allows tab, LF, CR and everything from U+0020 except the surrogate
// block and U+FFFE/U+FFFF; anything else makes the whole file unreadable.
const XML_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function xmlText(text: string): string {
  return text.replace(XML_FORBIDDEN, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

export function csvField(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const TIKTOK_COLUMNS = ["sku_id", "title", "description", "availability", "condition", "price", "link", "image_link", "brand", "item_group_id", "sale_price", "product_type"] as const;

export function feedHeader(vendor: FeedVendor, store: { title: string; link: string }): string {
  if (vendor === "tiktok") return `${TIKTOK_COLUMNS.join(",")}\n`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">',
    "<channel>",
    `<title>${xmlText(store.title)}</title>`,
    `<link>${xmlText(store.link)}</link>`,
    `<description>${xmlText(store.title)}</description>`,
    "",
  ].join("\n");
}

export function feedFooter(vendor: FeedVendor): string {
  return vendor === "tiktok" ? "" : "</channel>\n</rss>\n";
}

function availability(vendor: FeedVendor, available: boolean): string {
  if (vendor === "google") return available ? "in_stock" : "out_of_stock";
  return available ? "in stock" : "out of stock";
}

export function renderItem(vendor: FeedVendor, item: FeedItem): string {
  const fields: [string, string | null][] = [
    ["id", cut(item.id, FEED_LIMITS.id)],
    ["title", cut(item.title, FEED_LIMITS.title)],
    ["description", cut(item.description, FEED_LIMITS.description)],
    ["availability", availability(vendor, item.available)],
    ["condition", "new"],
    ["price", item.price],
    ["link", item.link],
    ["image_link", item.imageLink],
    ["brand", cut(item.brand, FEED_LIMITS.brand)],
    ["item_group_id", item.itemGroupId],
    ["sale_price", item.salePrice],
    ["product_type", cut(item.productType, FEED_LIMITS.productType)],
  ];
  if (vendor === "tiktok") {
    return `${fields.map(([, v]) => csvField(v ?? "")).join(",")}\n`;
  }
  const body = fields
    .filter(([, v]) => v !== null && v !== "")
    .map(([k, v]) => `<g:${k}>${xmlText(v!)}</g:${k}>`)
    .join("");
  return `<item>${body}</item>\n`;
}
