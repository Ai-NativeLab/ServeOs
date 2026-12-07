import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "@/lib/i18n/client";
import { RatingSummary, ProductReviews, ReviewItem } from "./ProductReviews";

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

  it("names the reviewer, or says 'A customer' / 'عميل' when no name may be shown", () => {
    const review = { id: "r", firstName: "Mona", rating: 5, body: null, reply: null, createdAt: "2026-12-01T00:00:00.000Z" };
    expect(render("en", React.createElement(ReviewItem, { review }))).toContain(">Mona<");
    expect(render("en", React.createElement(ReviewItem, { review: { ...review, firstName: null } }))).toContain(">A customer<");
    expect(render("ar", React.createElement(ReviewItem, { review: { ...review, firstName: null } }))).toContain(">عميل<");
  });
});
