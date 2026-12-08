/**
 * Meta's documented product fields, as read on 2026-12-08 from
 * https://developers.facebook.com/docs/marketing-api/catalog/reference
 * (the nine fields Meta says to provide for every item, their accepted values
 * and maximum lengths) and Meta's RSS example on
 * https://developers.facebook.com/docs/marketing-api/catalog/guides/metadata-tags
 * (`<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">`).
 *
 * UNVERIFIED: Meta's help-centre page that labels these "required" did not
 * render, so the developer reference's list stands in for it.
 */
export const META_RSS_ROOT = '<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">';

export const META_REQUIRED_FIELDS: Record<string, { maxLength?: number; values?: readonly string[]; pattern?: RegExp }> = {
  id: { maxLength: 100 },
  title: { maxLength: 200 },
  description: { maxLength: 9999 },
  availability: { values: ["in stock", "out of stock", "preorder"] },
  condition: { values: ["new", "refurbished", "used", "used_like_new", "used_good", "used_fair", "cpo", "open_box_new"] },
  // "9.99 USD": number, a space, an ISO 4217 code; "." as the decimal point.
  price: { pattern: /^\d+(\.\d{1,2})? [A-Z]{3}$/ },
  link: { pattern: /^https?:\/\/\S+$/ },
  image_link: { pattern: /^https?:\/\/\S+$/ },
  brand: { maxLength: 100 },
};

/** Required on variant items: every variant of one product shares it. */
export const META_VARIANT_FIELD = { item_group_id: { maxLength: 100 } };
