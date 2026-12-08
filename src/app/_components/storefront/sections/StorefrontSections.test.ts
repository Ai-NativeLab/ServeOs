import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RestaurantStorefront } from "../templates/RestaurantStorefront";
import { RetailStorefront } from "../templates/RetailStorefront";
import { GOLDEN_PROPS } from "../templates/golden-fixtures";
import { StorefrontSections } from "./StorefrontSections";
import type { PageDocument } from "@/server/pages/sections";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, prefetch() {} }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));

const doc = (sections: unknown[]): PageDocument => ({ v: 1, titleEn: "", titleAr: "", sections: sections as PageDocument["sections"] });
const P1 = "p1";

const layout = doc([
  { id: "faq001", type: "faq", hidden: false, settings: { headingEn: "Questions", headingAr: "أسئلة", items: [{ questionEn: "Open late?", questionAr: "", answerEn: "Until <b>11</b>", answerAr: "" }] } },
  { id: "cata01", type: "catalog", hidden: false, settings: {} },
  { id: "hide01", type: "text_image", hidden: true, settings: { headingEn: "Secret", headingAr: "", bodyEn: "", bodyAr: "", imageUrl: "", imagePosition: "end" } },
  { id: "ban001", type: "banners", hidden: false, settings: {} },
  { id: "vid001", type: "video", hidden: false, settings: { headingEn: "", headingAr: "", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } },
]);

function render(el: React.ReactElement) {
  return renderToStaticMarkup(el);
}

describe("home page with a published section layout", () => {
  const html = render(React.createElement(RestaurantStorefront, { ...GOLDEN_PROPS, locale: "en", sectionLayout: layout }));

  it("renders the sections in their order and skips hidden ones", () => {
    const order = [...html.matchAll(/data-section-type="([a-z_]+)"/g)].map((m) => m[1]);
    expect(order).toEqual(["faq", "catalog", "banners", "video"]);
    expect(html).not.toContain("Secret");
  });

  it("keeps the store's identity header, catalog and footer", () => {
    expect(html).toContain("Roma");
    expect(html).toContain("Koshary");
    expect(html).toContain("<footer");
    expect(html).toContain("https://cdn.example/b1.jpg");
  });

  it("escapes merchant text and builds the video embed itself", () => {
    expect(html).toContain("Until &lt;b&gt;11&lt;/b&gt;");
    expect(html).toContain('src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"');
    expect(html).toMatch(/<iframe[^>]*sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"/);
  });

  it("the video's own links (the title, 'Watch on YouTube') open in a normal new tab", () => {
    const sandbox = /<iframe[^>]*sandbox="([^"]*)"/.exec(html)?.[1].split(" ") ?? [];
    expect(sandbox).toEqual(expect.arrayContaining(["allow-popups", "allow-popups-to-escape-sandbox"]));
    // Still no top navigation or forms from inside the player.
    expect(sandbox).not.toContain("allow-top-navigation");
    expect(sandbox).not.toContain("allow-forms");
  });

  it("shows the banners only where the banners section is", () => {
    const withoutBanners = render(React.createElement(RestaurantStorefront, {
      ...GOLDEN_PROPS, locale: "en", sectionLayout: doc([{ id: "cata01", type: "catalog", hidden: false, settings: {} }]),
    }));
    expect(withoutBanners).not.toContain("https://cdn.example/b1.jpg");
  });

  it("a store with no banners renders no banners section at all (not an empty wrapper)", () => {
    const html = render(React.createElement(RestaurantStorefront, { ...GOLDEN_PROPS, banners: [], locale: "en", sectionLayout: layout }));
    expect([...html.matchAll(/data-section-type="([a-z_]+)"/g)].map((m) => m[1])).toEqual(["faq", "catalog", "video"]);
  });

  it("works for the shop templates too (their own catalog)", () => {
    const shop = render(React.createElement(RetailStorefront, { ...GOLDEN_PROPS, locale: "ar", sectionLayout: layout }));
    expect([...shop.matchAll(/data-section-type="([a-z_]+)"/g)].map((m) => m[1])).toEqual(["faq", "catalog", "banners", "video"]);
    expect(shop).toContain("أسئلة");
  });
});

describe("StorefrontSections", () => {
  const data = { menu: GOLDEN_PROPS.menu, banners: GOLDEN_PROPS.banners, branch: GOLDEN_PROPS.branches[0], currency: "EGP", locale: "en" as const };

  it("a hand-picked grid shows the picked products that are on sale, in the picked order", () => {
    const html = render(React.createElement(StorefrontSections, { doc: doc([
      { id: "grid01", type: "product_grid", hidden: false, settings: { headingEn: "Picks", headingAr: "", source: "picked", categoryId: "", productIds: ["p3", "gone", P1], limit: 8 } },
    ]), data }));
    expect(html.indexOf("Karkade")).toBeLessThan(html.indexOf("Koshary"));
    expect(html).toContain('href="/?product=p3"');
    expect(html).not.toContain("Fatta");
  });

  it("a category grid shows that category up to its limit", () => {
    const html = render(React.createElement(StorefrontSections, { doc: doc([
      { id: "grid01", type: "product_grid", hidden: false, settings: { headingEn: "", headingAr: "", source: "category", categoryId: "c1", productIds: [], limit: 1 } },
    ]), data }));
    expect(html).toContain("Koshary");
    expect(html).not.toContain("Fatta");
  });

  it("category tiles link to the catalog's category anchors", () => {
    const html = render(React.createElement(StorefrontSections, { doc: doc([
      { id: "tile01", type: "category_tiles", hidden: false, settings: { headingEn: "", headingAr: "", categoryIds: [] } },
    ]), data }));
    expect(html).toContain('href="/#category-c1"');
    expect(html).toContain('href="/#category-c2"');
  });

  it("store info shows the branch, hours and a map link built from the address", () => {
    const html = render(React.createElement(StorefrontSections, { doc: doc([
      { id: "info01", type: "store_info", hidden: false, settings: { headingEn: "", headingAr: "", showHours: true, showMap: true, mapUrl: "" } },
    ]), data }));
    expect(html).toContain("Zamalek street");
    expect(html).toContain("https://www.google.com/maps/search/?api=1&amp;query=Zamalek%20street");
    expect(html).toContain("09:00");
  });

  it("a featured product that is no longer published renders nothing", () => {
    const html = render(React.createElement(StorefrontSections, { doc: doc([
      { id: "feat01", type: "featured_product", hidden: false, settings: { headingEn: "Star", headingAr: "", blurbEn: "", blurbAr: "", productId: "gone" } },
    ]), data }));
    expect(html).not.toContain("Star");
  });

  it("the hero links only where the merchant's validated link points, in the reader's language", () => {
    const html = render(React.createElement(StorefrontSections, { doc: doc([
      { id: "hero01", type: "hero", hidden: false, settings: { headingEn: "Fresh", headingAr: "طازج", subheadingEn: "", subheadingAr: "", imageUrl: "https://cdn.example/h.jpg", ctaLabelEn: "Order", ctaLabelAr: "اطلب", ctaHref: "/pages/about" } },
    ]), data: { ...data, locale: "ar" } }));
    expect(html).toContain("طازج");
    expect(html).toContain('href="/pages/about"');
    expect(html).toContain("اطلب");
  });
});

describe("footer pages on the home page", () => {
  it("the shell passes published pages to the footer", () => {
    const html = render(React.createElement(RestaurantStorefront, { ...GOLDEN_PROPS, locale: "en", footerPages: [{ href: "/pages/returns", label: "Returns policy" }] }));
    expect(html).toContain('href="/pages/returns"');
  });
});
