import { describe, it, expect } from "vitest";
import {
  parsePageDocument, parseVideoUrl, videoEmbedSrc, isSafeLink, isAllowedImageUrl, isAllowedMapUrl,
  storedPageDocument, sectionChanges, defaultDocument, withAllowedImages, SECTION_TYPES, type PageDocument,
} from "./sections";

const MEDIA = "https://abc.supabase.co/storage/v1/object/public/media/11111111-1111-4111-8111-111111111111/";
const home = { kind: "home" as const, mediaBase: MEDIA };
const page = { kind: "policy" as const, mediaBase: MEDIA };
const titled = { titleEn: "Returns" };

function doc(sections: unknown[], extra: Record<string, unknown> = {}) {
  return { v: 1, titleEn: "", titleAr: "", sections, ...extra };
}

describe("parsePageDocument", () => {
  it("accepts every section type with its settings and fills defaults", () => {
    const r = parsePageDocument(doc([
      { id: "hero01", type: "hero", hidden: false, settings: { headingEn: "Fresh", headingAr: "طازج", imageUrl: `${MEDIA}section/a.jpg`, ctaHref: "/p/about", ctaLabelEn: "About" } },
      { id: "ban001", type: "banners", hidden: false, settings: {} },
      { id: "cat001", type: "category_tiles", hidden: true, settings: { categoryIds: [] } },
      { id: "grid01", type: "product_grid", hidden: false, settings: { source: "category", categoryId: "22222222-2222-4222-8222-222222222222", limit: 8 } },
      { id: "feat01", type: "featured_product", hidden: false, settings: { productId: "33333333-3333-4333-8333-333333333333" } },
      { id: "faq001", type: "faq", hidden: false, settings: { items: [{ questionEn: "Delivery?", answerEn: "Yes\nfast", questionAr: "", answerAr: "" }] } },
      { id: "txt001", type: "text_image", hidden: false, settings: { headingEn: "Us", bodyEn: "Since 1990", imagePosition: "end" } },
      { id: "vid001", type: "video", hidden: false, settings: { url: "https://youtu.be/dQw4w9WgXcQ" } },
      { id: "inf001", type: "store_info", hidden: false, settings: { showHours: true, showMap: true } },
      { id: "cata01", type: "catalog", hidden: false, settings: {} },
    ]), home);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.sections.map((s) => s.type)).toEqual([
      "hero", "banners", "category_tiles", "product_grid", "featured_product", "faq", "text_image", "video", "store_info", "catalog",
    ]);
    const hero = r.value.sections[0];
    expect(hero.settings).toMatchObject({ headingEn: "Fresh", headingAr: "طازج", subheadingEn: "", ctaLabelAr: "" });
    const video = r.value.sections[7];
    expect(video.settings).toMatchObject({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
    expect(SECTION_TYPES).toHaveLength(10);
  });

  it("drops unknown keys rather than storing them", () => {
    const r = parsePageDocument(doc([{ id: "ban001", type: "banners", hidden: false, settings: { style: "color:red" }, onclick: "x" }], titled), page);
    expect(r.ok && r.value.sections[0]).toEqual({ id: "ban001", type: "banners", hidden: false, settings: {} });
  });

  it("refuses an unknown section type, a bad id and duplicate ids, naming the path", () => {
    const r = parsePageDocument(doc([
      { id: "x1y2z3", type: "html", hidden: false, settings: {} },
      { id: "BAD ID", type: "banners", hidden: false, settings: {} },
      { id: "dup001", type: "banners", hidden: false, settings: {} },
      { id: "dup001", type: "catalog", hidden: false, settings: {} },
    ]), home);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(Object.keys(r.errors)).toEqual(expect.arrayContaining(["sections.0.type", "sections.1.id", "sections.3.id"]));
  });

  it("refuses markup in text and strips control characters, keeping newlines", () => {
    const bad = parsePageDocument(doc([{ id: "txt001", type: "text_image", hidden: false, settings: { bodyEn: "hi <script>alert(1)</script>" } }]), page);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors["sections.0.settings.bodyEn"]).toMatch(/plain text/i);
    const img = parsePageDocument(doc([{ id: "txt001", type: "text_image", hidden: false, settings: { headingAr: "<img src=x onerror=1>" } }]), page);
    expect(img.ok).toBe(false);
    const ok = parsePageDocument(doc([{ id: "txt001", type: "text_image", hidden: false, settings: { bodyEn: "a < b\u0007\nnext line" } }], titled), page);
    expect(ok.ok && ok.value.sections[0].settings).toMatchObject({ bodyEn: "a < b\nnext line" });
  });

  it("refuses text over its limit", () => {
    const r = parsePageDocument(doc([{ id: "hero01", type: "hero", hidden: false, settings: { headingEn: "x".repeat(121) } }], titled), page);
    expect(r.ok).toBe(false);
  });

  it("refuses images outside the store's own media folder when storage is configured", () => {
    const other = "https://abc.supabase.co/storage/v1/object/public/media/99999999-9999-4999-8999-999999999999/section/a.jpg";
    for (const imageUrl of [other, "http://abc.supabase.co/x.jpg", "javascript:alert(1)", "https://evil.example/a.jpg"]) {
      const r = parsePageDocument(doc([{ id: "hero01", type: "hero", hidden: false, settings: { imageUrl } }], titled), page);
      expect(r.ok, imageUrl).toBe(false);
    }
  });

  it("refuses unsafe CTA links", () => {
    for (const ctaHref of ["javascript:alert(1)", "//evil.example", "data:text/html,x", "http://evil.example", " /x"]) {
      const r = parsePageDocument(doc([{ id: "hero01", type: "hero", hidden: false, settings: { ctaHref } }], titled), page);
      expect(r.ok, ctaHref).toBe(false);
    }
  });

  it("refuses a video from a host that is not allow-listed", () => {
    const r = parsePageDocument(doc([{ id: "vid001", type: "video", hidden: false, settings: { url: "https://evil.example/embed/x" } }], titled), page);
    expect(r.ok).toBe(false);
  });

  it("allows the catalog section only on the home page, at most once", () => {
    expect(parsePageDocument(doc([{ id: "cata01", type: "catalog", hidden: false, settings: {} }], titled), page).ok).toBe(false);
    expect(parsePageDocument(doc([
      { id: "cata01", type: "catalog", hidden: false, settings: {} },
      { id: "cata02", type: "catalog", hidden: false, settings: {} },
    ]), home).ok).toBe(false);
  });

  it("the home page always keeps its catalog, visible (it carries the cart and ordering)", () => {
    const missing = parsePageDocument(doc([{ id: "ban001", type: "banners", hidden: false, settings: {} }]), home);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.errors.sections).toMatch(/catalog/i);
    const hidden = parsePageDocument(doc([{ id: "cata01", type: "catalog", hidden: true, settings: {} }]), home);
    expect(hidden.ok).toBe(false);
  });

  it("requires a title for policy and custom pages, in at least one language", () => {
    expect(parsePageDocument(doc([]), page).ok).toBe(false);
    expect(parsePageDocument(doc([], { titleAr: "سياسة" }), page).ok).toBe(true);
  });

  it("caps the number of sections", () => {
    const many = Array.from({ length: 31 }, (_, i) => ({ id: `s${String(i).padStart(5, "0")}`, type: "banners", hidden: false, settings: {} }));
    expect(parsePageDocument(doc(many, titled), page).ok).toBe(false);
  });

  it("validates the hand-picked product grid ids", () => {
    const r = parsePageDocument(doc([{ id: "grid01", type: "product_grid", hidden: false, settings: { source: "picked", productIds: ["not-a-uuid"] } }], titled), page);
    expect(r.ok).toBe(false);
  });
});

describe("storedPageDocument", () => {
  it("re-parses stored JSON and ignores anything invalid", () => {
    expect(storedPageDocument({ v: 1, titleEn: "", titleAr: "", sections: [{ id: "x", type: "html" }] }, "home")).toBeNull();
    expect(storedPageDocument(null, "home")).toBeNull();
    expect(storedPageDocument(defaultDocument("home"), "home")).toEqual(defaultDocument("home"));
  });
});

describe("withAllowedImages (render-time re-check)", () => {
  const stored = (imageUrl: string): PageDocument => storedPageDocument(doc([
    { id: "hero01", type: "hero", hidden: false, settings: { headingEn: "Hi", imageUrl } },
    { id: "text01", type: "text_image", hidden: false, settings: { bodyEn: "Body", imageUrl } },
  ], titled), "policy")!;

  it("a stored document keeps its images until they are checked for rendering", () => {
    expect(stored("https://evil.example/a.jpg").sections.map((s) => (s.settings as { imageUrl: string }).imageUrl))
      .toEqual(["https://evil.example/a.jpg", "https://evil.example/a.jpg"]);
  });
  it("blanks images outside this store's folder, or every image without storage; keeps its own", () => {
    const images = (d: PageDocument) => d.sections.map((s) => (s.settings as { imageUrl: string }).imageUrl);
    expect(images(withAllowedImages(stored("https://evil.example/a.jpg"), MEDIA))).toEqual(["", ""]);
    expect(images(withAllowedImages(stored(`${MEDIA}section/a.jpg`), null))).toEqual(["", ""]);
    expect(images(withAllowedImages(stored(`${MEDIA}section/a.jpg`), MEDIA))).toEqual([`${MEDIA}section/a.jpg`, `${MEDIA}section/a.jpg`]);
  });
});

describe("defaultDocument", () => {
  it("the home page starts as today's storefront: the banners, then the catalog", () => {
    expect(defaultDocument("home").sections.map((s) => s.type)).toEqual(["banners", "catalog"]);
  });
  it("a policy page starts titled in both languages", () => {
    const d = defaultDocument("policy", "returns");
    expect(d.titleEn).toBe("Returns policy");
    expect(d.titleAr).not.toBe("");
  });
});

describe("video urls", () => {
  it("accepts YouTube and Vimeo forms and builds the embed itself", () => {
    expect(parseVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3")).toEqual({ provider: "youtube", id: "dQw4w9WgXcQ" });
    expect(parseVideoUrl("https://youtube.com/shorts/dQw4w9WgXcQ")).toEqual({ provider: "youtube", id: "dQw4w9WgXcQ" });
    expect(parseVideoUrl("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ")).toEqual({ provider: "youtube", id: "dQw4w9WgXcQ" });
    expect(parseVideoUrl("https://vimeo.com/76979871")).toEqual({ provider: "vimeo", id: "76979871" });
    expect(parseVideoUrl("https://player.vimeo.com/video/76979871")).toEqual({ provider: "vimeo", id: "76979871" });
    expect(videoEmbedSrc({ provider: "youtube", id: "dQw4w9WgXcQ" })).toBe("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
    expect(videoEmbedSrc({ provider: "vimeo", id: "76979871" })).toBe("https://player.vimeo.com/video/76979871?dnt=1");
  });
  it("refuses look-alike hosts, bad ids and other schemes", () => {
    for (const u of [
      "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ", "https://evilyoutube.com/watch?v=dQw4w9WgXcQ",
      "http://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/watch?v=short",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ\"><script>", "https://vimeo.com/abc", "javascript:alert(1)",
    ]) expect(parseVideoUrl(u), u).toBeNull();
  });
});

describe("link and url checks", () => {
  it("isSafeLink allows site paths and https only", () => {
    expect(isSafeLink("/p/returns")).toBe(true);
    expect(isSafeLink("https://instagram.com/store")).toBe(true);
    expect(isSafeLink("//evil.example")).toBe(false);
    expect(isSafeLink("/\\evil.example")).toBe(false);
    expect(isSafeLink("https://user:pw@x.example")).toBe(false);
  });
  it("isAllowedImageUrl refuses every image without storage configured, and allows only this store's folder with it", () => {
    expect(isAllowedImageUrl("https://cdn.example/a.jpg", null)).toBe(false);
    expect(isAllowedImageUrl(`${MEDIA}section/a.jpg`, null)).toBe(false);
    expect(isAllowedImageUrl("http://cdn.example/a.jpg", null)).toBe(false);
    expect(isAllowedImageUrl(`${MEDIA}section/a.jpg`, MEDIA)).toBe(true);
    expect(isAllowedImageUrl(`${MEDIA}../../x.jpg`, MEDIA)).toBe(false);
  });
  it("isAllowedMapUrl allows the known map hosts only", () => {
    expect(isAllowedMapUrl("https://maps.app.goo.gl/abc")).toBe(true);
    expect(isAllowedMapUrl("https://www.google.com/maps/place/x")).toBe(true);
    expect(isAllowedMapUrl("https://maps.apple.com/?q=x")).toBe(true);
    expect(isAllowedMapUrl("https://www.google.com/search?q=x")).toBe(false);
    expect(isAllowedMapUrl("https://evil.example/maps")).toBe(false);
  });
});

describe("sectionChanges", () => {
  const a = { id: "aaaaaa", type: "banners", hidden: false, settings: {} } as const;
  const b = { id: "bbbbbb", type: "catalog", hidden: false, settings: {} } as const;
  const c = { id: "cccccc", type: "faq", hidden: false, settings: { headingEn: "", headingAr: "", items: [] } } as const;
  const d = (sections: readonly unknown[]): PageDocument => ({ v: 1, titleEn: "", titleAr: "", sections: sections as PageDocument["sections"] });

  it("names added, removed, moved, hidden, shown and edited sections", () => {
    const changes = sectionChanges(d([a, b]), d([b, { ...a, hidden: true }, c]));
    expect(changes).toEqual(expect.arrayContaining([
      { kind: "added", id: "cccccc", type: "faq" },
      { kind: "moved", id: "aaaaaa", type: "banners", from: 1, to: 2 },
      { kind: "hidden", id: "aaaaaa", type: "banners" },
    ]));
    expect(sectionChanges(d([a, c]), d([a])).map((x) => x.kind)).toEqual(["removed"]);
    expect(sectionChanges(d([c]), d([{ ...c, settings: { ...c.settings, headingEn: "Q" } }])).map((x) => x.kind)).toEqual(["edited"]);
    expect(sectionChanges(d([{ ...a, hidden: true }]), d([a])).map((x) => x.kind)).toEqual(["shown"]);
  });
  it("a first publish lists every section as added; identical documents change nothing", () => {
    expect(sectionChanges(null, d([a, b])).map((x) => x.kind)).toEqual(["added", "added"]);
    expect(sectionChanges(d([a, b]), d([a, b]))).toEqual([]);
  });
  it("a title change is reported", () => {
    expect(sectionChanges(d([]), { ...d([]), titleEn: "About" })).toEqual([{ kind: "title" }]);
  });
});

describe("landing page blocks (#239)", () => {
  const landing = { kind: "landing" as const, mediaBase: MEDIA };
  const form = { id: "form01", type: "order_form", hidden: false, settings: { headingEn: "Order now" } };
  const ok = (blocks: unknown[]) => parsePageDocument(doc(blocks, { titleEn: "Mug" }), landing);

  it("accepts the landing blocks with their settings", () => {
    const r = ok([
      { id: "hero01", type: "gallery_hero", hidden: false, settings: { headlineEn: "The mug", imageUrls: [`${MEDIA}section/a.jpg`] } },
      { id: "ben001", type: "benefits", hidden: false, settings: { items: [{ textEn: "Dishwasher safe", textAr: "" }] } },
      { id: "vid001", type: "video", hidden: false, settings: { url: "https://vimeo.com/76979871" } },
      { id: "faq001", type: "faq", hidden: false, settings: {} },
      form,
      { id: "bar001", type: "buy_bar", hidden: false, settings: { labelEn: "Buy now" } },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.sections.map((s) => s.type)).toEqual(["gallery_hero", "benefits", "video", "faq", "order_form", "buy_bar"]);
  });

  it("needs exactly one visible order form and at most one buy bar", () => {
    expect(ok([]).ok).toBe(false);
    expect(ok([{ ...form, hidden: true }]).ok).toBe(false);
    expect(ok([form, { ...form, id: "form02" }]).ok).toBe(false);
    const bar = { id: "bar001", type: "buy_bar", hidden: false, settings: {} };
    expect(ok([form, bar, { ...bar, id: "bar002" }]).ok).toBe(false);
  });

  it("refuses page-only sections on a landing page, and landing blocks on store pages", () => {
    expect(ok([form, { id: "cata01", type: "catalog", hidden: false, settings: {} }]).ok).toBe(false);
    expect(ok([form, { id: "grid01", type: "product_grid", hidden: false, settings: {} }]).ok).toBe(false);
    expect(parsePageDocument(doc([form], titled), page).ok).toBe(false);
  });

  it("checks gallery images like any other image", () => {
    expect(ok([form, { id: "hero01", type: "gallery_hero", hidden: false, settings: { imageUrls: ["https://evil.example/a.jpg"] } }]).ok).toBe(false);
    expect(ok([form, { id: "hero01", type: "gallery_hero", hidden: false, settings: { imageUrls: Array(7).fill(`${MEDIA}a.jpg`) } }]).ok).toBe(false);
  });

  it("a stored gallery keeps its images until rendering, which drops any outside the store's folder", () => {
    const stored = storedPageDocument(doc([
      form, { id: "hero01", type: "gallery_hero", hidden: false, settings: { imageUrls: ["https://evil.example/a.jpg", `${MEDIA}section/b.jpg`] } },
    ], { titleEn: "Mug" }), "landing");
    expect(stored).not.toBeNull();
    const gallery = (d: PageDocument) => (d.sections.find((s) => s.type === "gallery_hero")!.settings as { imageUrls: string[] }).imageUrls;
    expect(gallery(stored!)).toHaveLength(2);
    expect(gallery(withAllowedImages(stored!, MEDIA))).toEqual([`${MEDIA}section/b.jpg`]);
    expect(gallery(withAllowedImages(stored!, null))).toEqual([]);
  });
});
