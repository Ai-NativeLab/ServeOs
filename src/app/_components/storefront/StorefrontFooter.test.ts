import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StorefrontFooter, footerPageLinks } from "./StorefrontFooter";
import { createI18n } from "@/lib/i18n";

const pages = [{ slug: "returns", titleEn: "Returns policy", titleAr: "سياسة الاسترجاع" }, { slug: "our-story", titleEn: "", titleAr: "قصتنا" }];

describe("storefront footer pages (#238)", () => {
  it("lists published pages in the reader's language, falling back to the other one", () => {
    expect(footerPageLinks(pages, "en")).toEqual([
      { href: "/pages/returns", label: "Returns policy" },
      { href: "/pages/our-story", label: "قصتنا" },
    ]);
    const { t } = createI18n("ar");
    const html = renderToStaticMarkup(React.createElement(StorefrontFooter, { branch: null, whatsappNumber: null, t, pages: footerPageLinks(pages, "ar") }));
    expect(html).toContain('href="/pages/returns"');
    expect(html).toContain("سياسة الاسترجاع");
    expect(html).toContain("معلومات المتجر");
  });

  it("with no pages, a store with no branch and no WhatsApp still renders no footer", () => {
    const { t } = createI18n("en");
    expect(renderToStaticMarkup(React.createElement(StorefrontFooter, { branch: null, whatsappNumber: null, t, pages: [] }))).toBe("");
  });
});
