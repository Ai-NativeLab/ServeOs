import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { ensurePolicyPage, ensureHomePage, publishPage, savePageDraft, getPageForEditor, createCustomPage } from "@/server/pages";
import { issueThemePreviewToken } from "@/server/themes";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";

let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, prefetch() {} }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));

// next/font only runs under the Next compiler.
vi.mock("@/app/_components/storefront/StorefrontThemeFonts", () => ({ StorefrontThemeFonts: () => null }));

const { default: StorePage, generateMetadata } = await import("./page");

let n = 0;
async function store() {
  const slug = `ppage-${n++}`;
  const [t] = await db.insert(tenants).values({ slug, name: "Roma", country: "EG", status: "active" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro"); // custom pages need a plan with them
  return { tenantId: t.id, slug };
}
function on(slug: string, extra: Record<string, string> = {}) {
  requestHeaders = new Headers({ "x-surface": "storefront", "x-tenant-slug": slug, "x-locale": "en", ...extra });
}
async function render(pageSlug: string): Promise<string> {
  return renderToStaticMarkup(await StorePage({ params: Promise.resolve({ slug: pageSlug }), searchParams: Promise.resolve({}) }));
}

async function publishReturns(tenantId: string) {
  const id = await ensurePolicyPage(tenantId, "returns");
  const { draft } = await getPageForEditor(tenantId, id);
  await publishPage(tenantId, id, undefined, {
    ...draft, sections: [{ ...draft.sections[0], settings: { ...draft.sections[0].settings, bodyEn: "Returns within 14 days." } }],
  });
  return id;
}

beforeEach(() => {
  requestHeaders = new Headers();
});

describe("/pages/[slug] — store pages", () => {
  it("serves a published policy page with its title, body and the footer link to itself", async () => {
    const { tenantId, slug } = await store();
    await publishReturns(tenantId);
    on(slug);
    const html = await render("returns");
    expect(html).toContain("<h1");
    expect(html).toContain("Returns policy");
    expect(html).toContain("Returns within 14 days.");
    expect(html).toContain('href="/pages/returns"');
    expect((await generateMetadata({ params: Promise.resolve({ slug: "returns" }) })).title).toBe("Returns policy · Roma");
    expect((await generateMetadata({ params: Promise.resolve({ slug: "returns" }) })).robots).toBeUndefined();
  });

  it("declares its canonical URL on the store's own host, and that the one URL serves both languages", async () => {
    const { tenantId, slug } = await store();
    await publishReturns(tenantId);
    on(slug, { host: `${slug}.serveos.tech`, "x-forwarded-proto": "https", "x-locale": "ar" });
    const meta = await generateMetadata({ params: Promise.resolve({ slug: "returns" }) });
    const url = `https://${slug}.serveos.tech/pages/returns`;
    // The storefront picks the language per shopper (cookie, else the store's
    // default) on the same URL, so the page is its own canonical in both, and
    // x-default is the only honest alternate.
    expect(meta.alternates).toEqual({ canonical: url, languages: { "x-default": url } });
  });

  it("no canonical from a host header that is not a plain host name", async () => {
    const { tenantId, slug } = await store();
    await publishReturns(tenantId);
    on(slug, { host: "evil.example/x?y=" });
    expect((await generateMetadata({ params: Promise.resolve({ slug: "returns" }) })).alternates).toBeUndefined();
  });

  it("an unpublished, unknown or home page is a 404 for shoppers", async () => {
    const { tenantId, slug } = await store();
    await ensurePolicyPage(tenantId, "privacy");
    const home = await ensureHomePage(tenantId);
    await publishPage(tenantId, home, undefined, (await getPageForEditor(tenantId, home)).draft);
    on(slug);
    await expect(render("privacy")).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(render("nope")).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(render("home")).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("a verified preview link shows the unpublished draft, marked noindex", async () => {
    const { tenantId, slug } = await store();
    const id = await createCustomPage(tenantId, { slug: "our-story", titleEn: "Our story", titleAr: "قصتنا" });
    const { draft } = await getPageForEditor(tenantId, id);
    await savePageDraft(tenantId, id, { ...draft, sections: [{ ...draft.sections[0], settings: { ...draft.sections[0].settings, bodyEn: "Since 1990." } }] });
    const { token } = await issueThemePreviewToken(tenantId);
    on(slug, { "x-theme-preview": token });
    const html = await render("our-story");
    expect(html).toContain("Since 1990.");
    const meta = await generateMetadata({ params: Promise.resolve({ slug: "our-story" }) });
    expect(meta.robots).toEqual({ index: false, follow: false });
    // A made-up token is not a preview: the expired notice, never the draft.
    on(slug, { "x-theme-preview": "not-a-token" });
    const expired = await render("our-story");
    expect(expired).toContain("theme-preview-expired");
    expect(expired).not.toContain("Since 1990.");
  });

  it("does not exist on other surfaces", async () => {
    requestHeaders = new Headers({ "x-surface": "dashboard" });
    await expect(render("returns")).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
