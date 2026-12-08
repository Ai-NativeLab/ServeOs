import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createLandingPage, getLandingForEditor, publishLanding, saveLandingDraft, listLandingPages } from "@/server/landing";
import { landingStore } from "@/server/landing/test-helpers";
import { issueThemePreviewToken } from "@/server/themes";
import { updateProduct } from "@/server/catalog/service";
import { createBranch } from "@/server/branches/service";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { products } from "@/server/catalog/schema";

let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders, cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, prefetch() {} }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));
// after() runs once the response is sent; here its work is held until the test flushes it.
const pendingAfter: (() => unknown)[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => { pendingAfter.push(task); },
}));
async function flushAfter() {
  while (pendingAfter.length) await pendingAfter.shift()!();
}
// next/font only runs under the Next compiler.
vi.mock("@/app/_components/storefront/StorefrontThemeFonts", () => ({ StorefrontThemeFonts: () => null }));

const { default: LandingRoute, generateMetadata } = await import("./page");

const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const shopper = (ip: string) => ({ "x-forwarded-for": ip, "user-agent": PHONE });

function on(slug: string, extra: Record<string, string> = {}) {
  requestHeaders = new Headers({ "x-surface": "storefront", "x-tenant-slug": slug, "x-locale": "en", ...extra });
}
async function render(slug: string): Promise<string> {
  return renderToStaticMarkup(await LandingRoute({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({}) }));
}
async function published() {
  const s = await landingStore();
  const id = await createLandingPage(s.tenantId, { productId: s.productId, slug: "clay-mug" }, s.audit);
  const { draft } = await getLandingForEditor(s.tenantId, id);
  const doc = {
    ...draft,
    sections: draft.sections.map((b) => b.type === "benefits"
      ? { ...b, settings: { ...b.settings, items: [{ textEn: "Hand-thrown", textAr: "" }] } }
      : b),
  };
  await publishLanding(s.tenantId, id, s.audit, doc);
  return { ...s, id };
}

beforeEach(() => {
  requestHeaders = new Headers();
  pendingAfter.length = 0;
});

describe("/lp/[slug] — landing pages", () => {
  it("a store with several branches asks which one first, like /checkout", async () => {
    const s = await published();
    await createBranch(s.tenantId, { name: "Second" });
    on(s.slug);
    const html = await render("clay-mug");
    expect(html).toContain("Choose where to order from");
    expect(html).toContain("?branch=");
    expect(html).not.toContain('data-testid="landing-quantity"');
  });

  it("renders the product's page: hero, benefits, the order form and the phone buy bar", async () => {
    const s = await published();
    on(s.slug);
    const html = await render("clay-mug");
    expect(html).toContain("Clay mug");
    expect(html).toContain("Hand-thrown");
    expect(html).toContain('id="order"');
    expect(html).toMatch(/data-testid="buy-bar"[^>]*class="[^"]*sm:hidden/);
    expect(html).toContain('href="#order"');
    // The one-page checkout: quantity, then the storefront's own checkout form.
    expect(html).toContain('data-testid="landing-quantity"');
    expect(html).toContain("1× Clay mug");
    expect(html).toContain("Place order");
    expect((await generateMetadata({ params: Promise.resolve({ slug: "clay-mug" }) })).title).toBe("Clay mug · Mugs");
  });

  it("counts a shopper's view, never a preview's", async () => {
    const s = await published();
    on(s.slug, shopper("203.0.113.7"));
    await render("clay-mug");
    await flushAfter();
    const { token } = await issueThemePreviewToken(s.tenantId);
    on(s.slug, { ...shopper("198.51.100.9"), "x-theme-preview": token });
    await render("clay-mug");
    expect(pendingAfter).toHaveLength(0);
    expect((await listLandingPages(s.tenantId))[0].views).toBe(1);
  });

  it("renders without waiting on the view count, which is written after the response", async () => {
    const s = await published();
    on(s.slug, shopper("203.0.113.7"));
    expect(await render("clay-mug")).toContain('id="order"');
    expect(pendingAfter).toHaveLength(1);
    expect((await listLandingPages(s.tenantId))[0].views).toBe(0);
    await flushAfter();
    expect((await listLandingPages(s.tenantId))[0].views).toBe(1);
  });

  it("counts a visitor once a day; bots, link previews and prefetches not at all", async () => {
    const s = await published();
    for (let i = 0; i < 3; i++) {
      on(s.slug, shopper("203.0.113.7"));
      await render("clay-mug");
    }
    on(s.slug, shopper("198.51.100.9"));
    await render("clay-mug");
    on(s.slug, { "x-forwarded-for": "192.0.2.1", "user-agent": "WhatsApp/2.23.20.0 A" });
    await render("clay-mug");
    on(s.slug, { "x-forwarded-for": "192.0.2.2", "user-agent": "facebookexternalhit/1.1" });
    await render("clay-mug");
    on(s.slug, { ...shopper("192.0.2.3"), "next-router-prefetch": "1" });
    await render("clay-mug");
    await flushAfter();
    expect((await listLandingPages(s.tenantId))[0].views).toBe(2);
  });

  it("the order form's button says what the merchant set, in the shopper's language", async () => {
    const s = await published();
    const { draft } = await getLandingForEditor(s.tenantId, s.id);
    await publishLanding(s.tenantId, s.id, s.audit, {
      ...draft,
      sections: draft.sections.map((b) => (b.type === "order_form" ? { ...b, settings: { ...b.settings, buttonLabelEn: "Get yours", buttonLabelAr: "اطلبه الآن" } } : b)),
    });
    on(s.slug);
    const html = await render("clay-mug");
    expect(html).toContain("Get yours — ");
    expect(html).not.toContain("Place order");
    on(s.slug, { "x-locale": "ar" });
    expect(await render("clay-mug")).toContain("اطلبه الآن — ");
  });

  it("a verified preview shows the saved draft, marked noindex", async () => {
    const s = await published();
    const { draft } = await getLandingForEditor(s.tenantId, s.id);
    await saveLandingDraft(s.tenantId, s.id, {
      ...draft,
      sections: draft.sections.map((b) => (b.type === "gallery_hero" ? { ...b, settings: { ...b.settings, headlineEn: "Draft mug headline" } } : b)),
    }, s.audit);
    const { token } = await issueThemePreviewToken(s.tenantId);
    on(s.slug, { "x-theme-preview": token });
    expect(await render("clay-mug")).toContain("Draft mug headline");
    expect((await generateMetadata({ params: Promise.resolve({ slug: "clay-mug" }) })).robots).toEqual({ index: false, follow: false });
    on(s.slug);
    expect(await render("clay-mug")).not.toContain("Draft mug headline");
  });

  it("is a 404 when unpublished, unknown, off the storefront, or its product is no longer on sale", async () => {
    const s = await landingStore();
    await createLandingPage(s.tenantId, { productId: s.productId, slug: "draft-only" }, s.audit);
    on(s.slug);
    await expect(render("draft-only")).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(render("nope")).rejects.toThrow("NEXT_NOT_FOUND");
    const p = await published();
    await updateProduct(p.tenantId, p.productId, { isPublished: false });
    on(p.slug);
    await expect(render("clay-mug")).rejects.toThrow("NEXT_NOT_FOUND");
    requestHeaders = new Headers({ "x-surface": "dashboard" });
    await expect(render("clay-mug")).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("stops serving the page once its product becomes prescription-only", async () => {
    const s = await published();
    await withTenant(s.tenantId, (tx) => tx.update(products).set({ requiresPrescription: true }).where(eq(products.id, s.productId)));
    on(s.slug);
    await expect(render("clay-mug")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(await generateMetadata({ params: Promise.resolve({ slug: "clay-mug" }) })).toEqual({});
  });
});
