import { describe, it, expect } from "vitest";
import { requestOrigin, languageAlternates, productPath, categoryPath } from "./urls";

describe("storefront URLs", () => {
  it("derives the origin from the request host", () => {
    expect(requestOrigin("roma.serveos.tech", "https")).toBe("https://roma.serveos.tech");
    expect(requestOrigin("roma.serveos.tech", null)).toBe("https://roma.serveos.tech");
    expect(requestOrigin("roma.serveos.localhost:3000", null)).toBe("http://roma.serveos.localhost:3000");
    expect(requestOrigin("evil.com/<x>", null)).toBeNull();
    expect(requestOrigin(null, null)).toBeNull();
  });

  it("gives each language its own URL, the bare URL as x-default, and canonicalises to the rendered language", () => {
    expect(languageAlternates("https://r.x", productPath("koshary"), "ar")).toEqual({
      canonical: "https://r.x/p/koshary?lang=ar",
      languages: { ar: "https://r.x/p/koshary?lang=ar", en: "https://r.x/p/koshary?lang=en", "x-default": "https://r.x/p/koshary" },
    });
    expect(categoryPath("mains")).toBe("/c/mains");
  });
});
