import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "@/lib/i18n/client";
import { RatingSummary, ProductReviews } from "./ProductReviews";

const render = (locale: "en" | "ar", el: React.ReactElement) =>
  renderToStaticMarkup(React.createElement(LocaleProvider, { locale }, el));

describe("storefront rating", () => {
  it("shows nothing until a review is approved", () => {
    expect(render("en", React.createElement(RatingSummary, { rating: null }))).toBe("");
    expect(render("en", React.createElement(ProductReviews, { productId: "p", rating: null }))).toBe("");
  });

  it("states the average and count in English and Arabic", () => {
    const en = render("en", React.createElement(RatingSummary, { rating: { average: 4.5, count: 12 } }));
    expect(en).toContain("4.5 ★ · 12 reviews");
    expect(en).toContain('aria-label="Rated 4.5 out of 5"');
    expect(render("en", React.createElement(RatingSummary, { rating: { average: 5, count: 1 } }))).toContain("5 ★ · 1 review");
    const ar = render("ar", React.createElement(RatingSummary, { rating: { average: 4.5, count: 2 } }));
    expect(ar).toContain("تقييمان");
    expect(ar).toContain("التقييم 4.5 من 5");
  });

  it("renders a loading state for the list before the reviews arrive", () => {
    const html = render("ar", React.createElement(ProductReviews, { productId: "p", rating: { average: 4, count: 3 } }));
    expect(html).toContain("التقييمات");
    expect(html).toContain("جارٍ تحميل التقييمات");
  });
});
