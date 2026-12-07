import { describe, it, expect, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { storefrontPages } from "./schema";
import { tenants } from "@/server/tenancy/schema";
import { resolveHomeLayout, resolveStorefrontPage } from "./storefront";
import { ensureHomePage, ensurePolicyPage, publishPage, savePageDraft } from "./service";
import { defaultDocument } from "./sections";

let n = 0;
async function tenant() {
  const [t] = await db.insert(tenants).values({ slug: `sfp-${n++}`, name: "T", country: "EG" }).returning();
  return t.id;
}
const faqFirst = { ...defaultDocument("home"), sections: [{ id: "faq001", type: "faq", hidden: false, settings: {} }, ...defaultDocument("home").sections] };

describe("resolveHomeLayout", () => {
  it("a store without a published layout gets null (the original home page), live and in preview", async () => {
    const id = await tenant();
    expect(await resolveHomeLayout(id, "live")).toBeNull();
    expect(await resolveHomeLayout(id, "preview")).toBeNull();
    await ensureHomePage(id);
    expect(await resolveHomeLayout(id, "live")).toBeNull();
  });

  it("shoppers get the published layout; a verified preview gets the draft", async () => {
    const id = await tenant();
    const page = await ensureHomePage(id);
    await publishPage(id, page, undefined, defaultDocument("home"));
    await savePageDraft(id, page, faqFirst);
    expect((await resolveHomeLayout(id, "live"))?.sections[0].type).toBe("banners");
    expect((await resolveHomeLayout(id, "preview"))?.sections[0].type).toBe("faq");
    // An expired preview link shows the live store, never the draft.
    expect((await resolveHomeLayout(id, "expired"))?.sections[0].type).toBe("banners");
  });

  it("a read failure degrades to the original home page", async () => {
    expect(await resolveHomeLayout("not-a-uuid", "live")).toBeNull();
  });
});

describe("stored images are re-checked when a page renders", () => {
  afterEach(() => vi.unstubAllEnvs());
  const hero = (imageUrl: string) => ({ id: "hero01", type: "hero", hidden: false, settings: { headingEn: "Hi", imageUrl } });
  const imageOf = (doc: { sections: { settings: unknown }[] } | null | undefined) => (doc?.sections[0].settings as { imageUrl: string }).imageUrl;

  it("an image stored before the rules (or written around them) is dropped, live and in preview; the store's own stays", async () => {
    vi.stubEnv("SUPABASE_URL", "https://abc.supabase.co");
    const id = await tenant();
    const own = `https://abc.supabase.co/storage/v1/object/public/media/${id}/section/a.jpg`;
    const home = await ensureHomePage(id);
    const about = await ensurePolicyPage(id, "about");
    const homeDoc = (url: string) => ({ ...defaultDocument("home"), sections: [hero(url), ...defaultDocument("home").sections] });
    const aboutDoc = (url: string) => ({ ...defaultDocument("policy", "about"), sections: [hero(url)] });
    await withTenant(id, async (tx) => {
      await tx.update(storefrontPages).set({ published: homeDoc("https://evil.example/a.jpg"), draft: homeDoc("https://evil.example/b.jpg") }).where(eq(storefrontPages.id, home));
      await tx.update(storefrontPages).set({ published: aboutDoc("https://evil.example/c.jpg"), draft: aboutDoc(own) }).where(eq(storefrontPages.id, about));
    });
    expect(imageOf(await resolveHomeLayout(id, "live"))).toBe("");
    expect(imageOf(await resolveHomeLayout(id, "preview"))).toBe("");
    expect(imageOf((await resolveStorefrontPage(id, "about", "live"))?.doc)).toBe("");
    expect(imageOf((await resolveStorefrontPage(id, "about", "preview"))?.doc)).toBe(own);
  });

  it("without storage configured no stored image renders", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    const id = await tenant();
    const home = await ensureHomePage(id);
    const doc = { ...defaultDocument("home"), sections: [hero("https://abc.supabase.co/storage/v1/object/public/media/x/a.jpg"), ...defaultDocument("home").sections] };
    await withTenant(id, (tx) => tx.update(storefrontPages).set({ published: doc }).where(eq(storefrontPages.id, home)));
    expect(imageOf(await resolveHomeLayout(id, "live"))).toBe("");
  });
});
