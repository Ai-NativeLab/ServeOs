import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RestaurantStorefront } from "./RestaurantStorefront";
import { RetailStorefront } from "./RetailStorefront";
import { PharmacyStorefront } from "./PharmacyStorefront";
import { TimberStorefront } from "./TimberStorefront";
import type { PublishedMenu } from "@/server/catalog/schema";
import type { Branch } from "@/server/branches/schema";
import type { Banner } from "@/server/banners/schema";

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
const product = (id: string, nameEn: string, price: number, featured = false) => ({
  id, nameEn, nameAr: `${nameEn} ع`, descriptionEn: "Good", descriptionAr: "جيد", effectivePrice: price,
  unitOfMeasure: null, requiresPrescription: false, imageUrl: `https://cdn.example/${id}.jpg`, brand: null,
  inStock: true, variants: [], isFeatured: featured, createdAt: "2020-01-01T00:00:00.000Z", modifierGroups: [],
});
export const GOLDEN_MENU: PublishedMenu = {
  categories: [
    { id: "c1", nameEn: "Mains", nameAr: "رئيسي", imageUrl: null, products: [product("p1", "Koshary", 60, true), product("p2", "Fatta", 90)] },
    { id: "c2", nameEn: "Drinks", nameAr: "مشروبات", imageUrl: null, products: [product("p3", "Karkade", 20)] },
  ],
};
const branch = (id: string, name: string): Branch => ({
  id, tenantId: "t", name, address: `${name} street`, phone: "+201000000000", replyToEmail: null, isActive: true,
  acceptingOrders: true, openingHours: [{ day: "sat", open: "09:00", close: "22:00", closed: false }] as Branch["openingHours"],
  sortOrder: 0, createdAt: new Date("2020-01-01T00:00:00Z"),
});
const banners: Banner[] = [{
  id: "b1", tenantId: "t", titleEn: "Sale", titleAr: "تخفيض", imageUrl: "https://cdn.example/b1.jpg", linkUrl: "/x",
  isActive: true, sortOrder: 0, startsAt: null, endsAt: null, createdAt: new Date("2020-01-01T00:00:00Z"),
}];
export const GOLDEN_PROPS = {
  tenant: { name: "Roma", logoUrl: null, coverImageUrl: null, tagline: "Since 1990", cuisine: "Egyptian", currency: "EGP", primaryColor: "#1E3A8A" },
  banners, menu: GOLDEN_MENU, branches: [branch("br1", "Zamalek"), branch("br2", "Maadi")],
  branchSummaries: [{ id: "br1", name: "Zamalek", open: true }, { id: "br2", name: "Maadi", open: true }],
  activeBranch: null, openState: null, paused: false, orderingEnabled: true, slug: "roma", popularIds: ["p2"],
  whatsappNumber: "+201000000000", openLabel: null, etaLabel: null, minOrderLabel: null,
};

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
