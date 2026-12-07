import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RestaurantStorefront } from "./RestaurantStorefront";
import { RetailStorefront } from "./RetailStorefront";
import { PharmacyStorefront } from "./PharmacyStorefront";
import { TimberStorefront } from "./TimberStorefront";
import { GOLDEN_PROPS } from "./golden-fixtures";

// The branch selector navigates with the App Router; rendering needs none.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, prefetch() {} }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));

/**
 * The whole storefront home page, byte for byte, for a store with banners, a
 * catalog, two branches and WhatsApp. The golden files were recorded against
 * the shell BEFORE sections existed (#238): a store that never publishes a
 * section layout must keep rendering exactly this.
 */
const TEMPLATES = { restaurant: RestaurantStorefront, retail: RetailStorefront, pharmacy: PharmacyStorefront, timber: TimberStorefront };

describe("storefront home without a section layout", () => {
  for (const [name, Template] of Object.entries(TEMPLATES)) {
    for (const locale of ["en", "ar"] as const) {
      it(`${name} (${locale}) renders exactly the pre-sections markup`, async () => {
        const html = renderToStaticMarkup(React.createElement(Template, { ...GOLDEN_PROPS, locale }));
        await expect(html).toMatchFileSnapshot(`./__golden__/${name}-${locale}.html`);
      });
    }
  }
});
