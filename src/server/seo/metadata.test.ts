import { describe, it, expect } from "vitest";
import { buildItemMetadata, buildHomeAlternates, socialImage, type ItemSeoInput } from "./metadata";

const STORAGE = "https://abc.supabase.co";
const IMG = `${STORAGE}/storage/v1/object/public/media/t1/koshary.jpg`;
const LOGO = `${STORAGE}/storage/v1/object/public/media/t1/logo.png`;
const base: ItemSeoInput = {
  kind: "product", locale: "en", defaultLocale: "ar", origin: "https://abu.serveos.tech", path: "/p/koshary",
  storeName: "Abu Tarek", storeLogo: LOGO,
  name: { en: "Koshary", ar: "كشري" }, description: { en: "Rice, lentils and pasta", ar: "أرز وعدس ومكرونة" },
  seoTitle: { en: null, ar: null }, seoDescription: { en: null, ar: null },
  image: IMG, price: { amount: 50, currency: "EGP" }, storageUrl: STORAGE,
};

describe("buildItemMetadata", () => {
  it("previews a product with its image, name and price", () => {
    const m = buildItemMetadata(base);
    expect(m.title).toBe("Koshary · Abu Tarek");
    expect(m.description).toMatch(/^EGP\s?50(\.00)? — Rice, lentils and pasta$/);
    expect(m.alternates).toEqual({
      canonical: "https://abu.serveos.tech/p/koshary?lang=en",
      languages: {
        ar: "https://abu.serveos.tech/p/koshary?lang=ar", en: "https://abu.serveos.tech/p/koshary?lang=en",
        // x-default is the store language's canonical URL, never the bare entry URL.
        "x-default": "https://abu.serveos.tech/p/koshary?lang=ar",
      },
    });
    expect(m.openGraph).toMatchObject({ title: "Koshary · Abu Tarek", url: "https://abu.serveos.tech/p/koshary?lang=en", images: [{ url: IMG, alt: "Koshary" }], siteName: "Abu Tarek" });
    expect(m.twitter).toMatchObject({ card: "summary_large_image", images: [IMG] });
  });

  it("speaks the page's language, and the merchant's overrides win", () => {
    const m = buildItemMetadata({ ...base, locale: "ar", seoTitle: { en: "x", ar: "أفضل كشري في القاهرة" }, seoDescription: { en: null, ar: "طبق مصري" } });
    expect(m.title).toBe("أفضل كشري في القاهرة");
    expect(m.description).toContain("طبق مصري");
    expect((m.alternates as { canonical: string }).canonical).toBe("https://abu.serveos.tech/p/koshary?lang=ar");
  });

  it("never offers an image from outside our storage; falls back to the logo, then to none", () => {
    expect(buildItemMetadata({ ...base, image: "https://evil.example/x.jpg" }).openGraph).toMatchObject({ images: [{ url: LOGO }] });
    const bare = buildItemMetadata({ ...base, image: "javascript:alert(1)", storeLogo: "https://evil.example/l.png" });
    expect(bare.openGraph).not.toHaveProperty("images");
    expect(bare.twitter).toMatchObject({ card: "summary" });
  });

  it("keeps the title and description within the lengths search results show", () => {
    const m = buildItemMetadata({ ...base, name: { en: "K".repeat(200), ar: null }, description: { en: "d".repeat(400), ar: null } });
    expect((m.title as string).length).toBeLessThanOrEqual(70);
    expect((m.description as string).length).toBeLessThanOrEqual(160);
  });

  it("describes a category without a price", () => {
    const m = buildItemMetadata({ ...base, kind: "category", path: "/c/mains", name: { en: "Mains", ar: null }, description: { en: null, ar: null }, price: undefined });
    expect(m.description).toBe("Mains at Abu Tarek");
  });
});

describe("buildHomeAlternates", () => {
  it("canonicalises the home page to its rendered language with the same scheme", () => {
    expect(buildHomeAlternates("https://abu.serveos.tech", "ar", "en").alternates).toEqual({
      canonical: "https://abu.serveos.tech/?lang=ar",
      languages: {
        ar: "https://abu.serveos.tech/?lang=ar", en: "https://abu.serveos.tech/?lang=en",
        "x-default": "https://abu.serveos.tech/?lang=en",
      },
    });
  });
});

describe("socialImage", () => {
  it("takes the first candidate on our own storage", () => {
    expect(socialImage([null, "https://evil.example/a.png", LOGO], STORAGE)).toBe(LOGO);
    expect(socialImage([IMG], undefined)).toBeNull();
  });
});
