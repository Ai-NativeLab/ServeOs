import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "@/lib/i18n/client";
import { ProductGallery, galleryStep } from "./ProductGallery";

const render = (locale: "en" | "ar", images: string[]) =>
  renderToStaticMarkup(React.createElement(LocaleProvider, { locale }, React.createElement(ProductGallery, { images, alt: "Tea" })));

describe("ProductGallery", () => {
  it("renders nothing without images", () => {
    expect(render("en", [])).toBe("");
  });

  it("one image renders as a plain picture with no carousel controls", () => {
    const html = render("en", ["https://x/1.jpg"]);
    expect(html).toContain('src="https://x/1.jpg"');
    expect(html).not.toContain("carousel");
    expect(html).not.toContain("Next image");
  });

  it("several images render a labelled, focusable carousel with prev/next and one dot per image", () => {
    const html = render("en", ["https://x/1.jpg", "https://x/2.jpg", "https://x/3.jpg"]);
    expect(html).toContain('aria-roledescription="carousel"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain("Image 1 of 3");
    expect(html).toContain("Image 3 of 3");
    expect(html).toContain('aria-label="Previous image"');
    expect(html).toContain('aria-label="Next image"');
    expect(html.match(/aria-label="Show image \d"/g)).toHaveLength(3);
    expect(html).toContain("snap-x");
  });

  it("speaks Arabic in the Arabic storefront", () => {
    const html = render("ar", ["https://x/1.jpg", "https://x/2.jpg"]);
    expect(html).toContain("الصورة 1 من 2");
    expect(html).toContain('aria-label="الصورة التالية"');
  });

  it("arrow keys follow reading direction and stop at the ends", () => {
    expect(galleryStep("ArrowRight", "ltr", 0, 3)).toBe(1);
    expect(galleryStep("ArrowLeft", "ltr", 0, 3)).toBe(0);
    expect(galleryStep("ArrowRight", "rtl", 1, 3)).toBe(0);
    expect(galleryStep("ArrowLeft", "rtl", 1, 3)).toBe(2);
    expect(galleryStep("ArrowLeft", "rtl", 2, 3)).toBe(2);
    expect(galleryStep("Home", "ltr", 2, 3)).toBe(0);
    expect(galleryStep("End", "ltr", 0, 3)).toBe(2);
    expect(galleryStep("Enter", "ltr", 1, 3)).toBeNull();
  });
});
