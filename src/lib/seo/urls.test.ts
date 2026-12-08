import { describe, it, expect } from "vitest";
import { requestOrigin, languageAlternates, productPath, categoryPath, sitemapUrls, redirectSearch } from "./urls";

describe("storefront URLs", () => {
  it("derives the origin from the request host", () => {
    expect(requestOrigin("roma.serveos.tech", "https")).toBe("https://roma.serveos.tech");
    expect(requestOrigin("roma.serveos.tech", null)).toBe("https://roma.serveos.tech");
    expect(requestOrigin("roma.serveos.localhost:3000", null)).toBe("http://roma.serveos.localhost:3000");
    expect(requestOrigin("evil.com/<x>", null)).toBeNull();
    expect(requestOrigin(null, null)).toBeNull();
  });

  it("canonicalises every page to the language it rendered, and points x-default at the store language's canonical URL", () => {
    expect(languageAlternates("https://r.x", productPath("koshary"), "en", "ar")).toEqual({
      canonical: "https://r.x/p/koshary?lang=en",
      languages: {
        ar: "https://r.x/p/koshary?lang=ar",
        en: "https://r.x/p/koshary?lang=en",
        "x-default": "https://r.x/p/koshary?lang=ar",
      },
    });
    expect(categoryPath("mains")).toBe("/c/mains");
  });

  it("lists exactly the canonical URLs in the sitemap — one per language — each with the same alternates", () => {
    const entries = sitemapUrls("https://r.x", "/c/mains", "en");
    expect(entries.map((e) => e.url)).toEqual(["https://r.x/c/mains?lang=ar", "https://r.x/c/mains?lang=en"]);
    for (const e of entries) {
      expect(e.alternates.languages).toEqual(languageAlternates("https://r.x", "/c/mains", "ar", "en").languages);
      // Every URL listed is the canonical of the page it serves.
      const lang = new URL(e.url).searchParams.get("lang") as "ar" | "en";
      expect(languageAlternates("https://r.x", "/c/mains", lang, "en").canonical).toBe(e.url);
    }
    // x-default is itself one of the listed canonical URLs.
    expect(entries.map((e) => e.url)).toContain(entries[0].alternates.languages["x-default"]);
  });
});

describe("redirect query", () => {
  it("keeps the language, the branch and campaign parameters, and drops everything else", () => {
    const q = new URLSearchParams("lang=ar&branch=b1&utm_source=Summer Sale&utm_campaign=x&fbclid=F&ttclid=T&gclid=G&product=123&evil=<x>");
    expect(redirectSearch(q)).toBe("?lang=ar&branch=b1&utm_source=Summer+Sale&utm_campaign=x&fbclid=F&ttclid=T&gclid=G");
  });

  it("keeps the chosen variant across a slug redirect, so a feed item's link still lands on its price", () => {
    expect(redirectSearch(new URLSearchParams("lang=en&variant=0b9c6a52-8f8e-4a35-9a51-6c1f1e7b2a10"))).toBe("?lang=en&variant=0b9c6a52-8f8e-4a35-9a51-6c1f1e7b2a10");
  });

  it("drops an unknown language and returns nothing when nothing is kept", () => {
    expect(redirectSearch(new URLSearchParams("lang=fr&product=1"))).toBe("");
    expect(redirectSearch({ lang: ["en", "ar"], branch: undefined })).toBe("?lang=en");
  });
});
