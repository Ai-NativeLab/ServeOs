import { describe, it, expect, afterEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { auditEvents } from "@/server/audit/schema";
import { verifyChain } from "@/server/audit/verifier";
import type { AuditActorInput } from "@/server/audit/service";
import { storefrontPages } from "./schema";
import { plans, subscriptions } from "@/server/subscription/schema";
import { FeatureNotAvailableError } from "@/server/entitlements";
import {
  ensureHomePage, ensurePolicyPage, createCustomPage, savePageDraft, discardPageDraft, publishPage, revertPage,
  unpublishPage, deleteCustomPage, getPageForEditor, listPages, getPublishedHome, getPublishedPage, listFooterPages,
  getPageDraft, InvalidPageError, NoPageDraftError, NothingToRevertPageError, PageSlugTakenError, InvalidPageSlugError,
  PageNotFoundError, NotACustomPageError, CustomPageLimitError,
} from "./index";
import { defaultDocument, type PageDocument } from "./sections";

let n = 0;
async function setup(plan = "pro") {
  const [t] = await db.insert(tenants).values({ slug: `pages-${n++}`, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, plan);
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `pages-${n}@x.com`, status: "active" }).returning();
  const audit: AuditActorInput = {
    actorUserId: u.id, actorType: "user", roleKey: "owner",
    fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null },
  };
  return { tenantId: t.id, userId: u.id, audit };
}

async function events(tenantId: string, action: string) {
  return withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));
}

const faq = { id: "faq001", type: "faq", hidden: false, settings: { headingEn: "Questions", items: [] } };
const reordered = (doc: PageDocument) => ({ ...doc, sections: [faq, ...[...doc.sections].reverse()] });

afterEach(() => vi.unstubAllEnvs());

describe("home page", () => {
  it("a store that never opened the editor has no published home", async () => {
    const { tenantId } = await setup();
    expect(await getPublishedHome(tenantId)).toBeNull();
    expect(await listPages(tenantId)).toEqual([]);
  });

  it("opening the editor creates the home draft as today's layout, once, audited", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensureHomePage(tenantId, audit);
    expect(await ensureHomePage(tenantId, audit)).toBe(id);
    const page = await getPageForEditor(tenantId, id);
    expect(page.draft).toEqual(defaultDocument("home"));
    expect(page.published).toBeNull();
    expect(await events(tenantId, "page.created")).toHaveLength(1);
    expect(await getPublishedHome(tenantId)).toBeNull();
  });

  it("rearranging, saving and publishing makes the new order live, with the change list audited", async () => {
    const { tenantId, audit, userId } = await setup();
    const id = await ensureHomePage(tenantId, audit);
    const next = reordered(defaultDocument("home"));
    await savePageDraft(tenantId, id, next, audit);
    expect(await getPublishedHome(tenantId)).toBeNull();
    await publishPage(tenantId, id, audit);
    const live = await getPublishedHome(tenantId);
    expect(live?.sections.map((s) => s.type)).toEqual(["faq", "catalog", "banners"]);
    const [ev] = await events(tenantId, "page.published");
    expect(ev.metadata).toMatchObject({ slug: "home", roleKey: "owner" });
    expect((ev.metadata as { changes: { kind: string }[] }).changes.map((c) => c.kind)).toEqual(["added", "added", "added"]);
    expect((await getPageForEditor(tenantId, id)).publishedBy).toBe(userId);
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("publish with the editor's document saves it as the draft in the same step", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensureHomePage(tenantId, audit);
    await publishPage(tenantId, id, audit, reordered(defaultDocument("home")));
    expect((await getPublishedHome(tenantId))?.sections[0].type).toBe("faq");
    expect(await events(tenantId, "page.draft_saved")).toHaveLength(1);
  });

  it("refuses an invalid document and stores nothing", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensureHomePage(tenantId, audit);
    const bad = { ...defaultDocument("home"), sections: [{ id: "vid001", type: "video", hidden: false, settings: { url: "https://evil.example/x" } }, ...defaultDocument("home").sections] };
    const err = await savePageDraft(tenantId, id, bad, audit).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidPageError);
    expect(Object.keys((err as InvalidPageError).fields)).toContain("sections.0.settings.url");
    expect((await getPageForEditor(tenantId, id)).draftSaved).toBe(false);
    await expect(publishPage(tenantId, id, audit, bad)).rejects.toBeInstanceOf(InvalidPageError);
  });

  it("checks images against this store's media folder when storage is configured", async () => {
    vi.stubEnv("SUPABASE_URL", "https://abc.supabase.co");
    const { tenantId, audit } = await setup();
    const id = await ensureHomePage(tenantId, audit);
    const hero = (imageUrl: string) => ({ ...defaultDocument("home"), sections: [{ id: "hero01", type: "hero", hidden: false, settings: { imageUrl } }, ...defaultDocument("home").sections] });
    await expect(savePageDraft(tenantId, id, hero("https://abc.supabase.co/storage/v1/object/public/media/00000000-0000-4000-8000-000000000000/section/a.jpg"), audit))
      .rejects.toBeInstanceOf(InvalidPageError);
    await savePageDraft(tenantId, id, hero(`https://abc.supabase.co/storage/v1/object/public/media/${tenantId}/section/a.jpg`), audit);
  });

  it("without storage configured, refuses every image URL rather than accepting any https address", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    const { tenantId, audit } = await setup();
    const id = await ensureHomePage(tenantId, audit);
    const hero = { ...defaultDocument("home"), sections: [{ id: "hero01", type: "hero", hidden: false, settings: { headingEn: "Hi", imageUrl: "https://evil.example/a.jpg" } }, ...defaultDocument("home").sections] };
    await expect(savePageDraft(tenantId, id, hero, audit)).rejects.toBeInstanceOf(InvalidPageError);
  });

  it("discard returns the draft to the published document", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensureHomePage(tenantId, audit);
    await publishPage(tenantId, id, audit, defaultDocument("home"));
    await savePageDraft(tenantId, id, reordered(defaultDocument("home")), audit);
    await discardPageDraft(tenantId, id, audit);
    expect((await getPageForEditor(tenantId, id)).draft).toEqual(defaultDocument("home"));
    expect(await events(tenantId, "page.draft_discarded")).toHaveLength(1);
  });

  it("publishing with no saved draft is refused", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensureHomePage(tenantId, audit);
    await expect(publishPage(tenantId, id, audit)).rejects.toBeInstanceOf(NoPageDraftError);
  });

  it("revert restores what the last publish replaced; unpublish returns the store to its original home", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensureHomePage(tenantId, audit);
    await expect(revertPage(tenantId, id, audit)).rejects.toBeInstanceOf(NothingToRevertPageError);
    await publishPage(tenantId, id, audit, defaultDocument("home"));
    await publishPage(tenantId, id, audit, reordered(defaultDocument("home")));
    await revertPage(tenantId, id, audit);
    expect((await getPublishedHome(tenantId))?.sections.map((s) => s.type)).toEqual(["banners", "catalog"]);
    await unpublishPage(tenantId, id, audit);
    expect(await getPublishedHome(tenantId)).toBeNull();
    expect(await events(tenantId, "page.reverted")).toHaveLength(1);
    expect(await events(tenantId, "page.unpublished")).toHaveLength(1);
    // The unpublish itself is revertible.
    await revertPage(tenantId, id, audit);
    expect((await getPublishedHome(tenantId))?.sections.map((s) => s.type)).toEqual(["banners", "catalog"]);
  });

  it("a stored document that no longer parses is ignored, not rendered", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensureHomePage(tenantId, audit);
    await withTenant(tenantId, (tx) => tx.update(storefrontPages).set({ published: { v: 1, sections: [{ id: "x", type: "html" }] } }).where(eq(storefrontPages.id, id)));
    expect(await getPublishedHome(tenantId)).toBeNull();
  });
});

describe("policy and custom pages", () => {
  it("a policy page is created titled in both languages, published, and listed in the footer", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensurePolicyPage(tenantId, "returns", audit);
    expect(await getPublishedPage(tenantId, "returns")).toBeNull();
    expect(await listFooterPages(tenantId)).toEqual([]);
    const draft = (await getPageForEditor(tenantId, id)).draft;
    await publishPage(tenantId, id, audit, {
      ...draft,
      sections: [{ id: "text0000", type: "text_image", hidden: false, settings: { bodyEn: "Return within 14 days.", bodyAr: "الاسترجاع خلال ١٤ يوماً." } }],
    });
    const page = await getPublishedPage(tenantId, "returns");
    expect(page?.doc.titleEn).toBe("Returns policy");
    expect(await listFooterPages(tenantId)).toEqual([{ slug: "returns", titleEn: "Returns policy", titleAr: "سياسة الاسترجاع" }]);
  });

  it("the home page is never served as a page", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensureHomePage(tenantId, audit);
    await publishPage(tenantId, id, audit, defaultDocument("home"));
    expect(await getPublishedPage(tenantId, "home")).toBeNull();
    expect(await listFooterPages(tenantId)).toEqual([]);
  });

  it("refuses an unknown policy slug", async () => {
    const { tenantId, audit } = await setup();
    await expect(ensurePolicyPage(tenantId, "nope" as "about", audit)).rejects.toBeInstanceOf(InvalidPageSlugError);
  });

  it("custom pages: slug rules, uniqueness, delete", async () => {
    const { tenantId, audit } = await setup();
    for (const slug of ["Bad Slug", "-x", "returns", "home", "checkout", "a".repeat(49)]) {
      await expect(createCustomPage(tenantId, { slug, titleEn: "X", titleAr: "" }, audit), slug).rejects.toBeInstanceOf(InvalidPageSlugError);
    }
    const id = await createCustomPage(tenantId, { slug: "our-story", titleEn: "Our story", titleAr: "قصتنا" }, audit);
    await expect(createCustomPage(tenantId, { slug: "our-story", titleEn: "Again", titleAr: "" }, audit)).rejects.toBeInstanceOf(PageSlugTakenError);
    expect((await listPages(tenantId)).map((p) => [p.slug, p.kind, p.status])).toEqual([["our-story", "custom", "draft"]]);
    await deleteCustomPage(tenantId, id, audit);
    expect(await listPages(tenantId)).toEqual([]);
    expect(await events(tenantId, "page.deleted")).toHaveLength(1);
  });

  it("the storefront's own route names are never page addresses", async () => {
    const { tenantId, audit } = await setup();
    for (const slug of ["p", "c", "lp", "pages", "checkout", "account", "order", "api", "dashboard", "login", "register", "subscribe", "admin", "sitemap", "robots"]) {
      await expect(createCustomPage(tenantId, { slug, titleEn: "X", titleAr: "" }, audit), slug).rejects.toBeInstanceOf(InvalidPageSlugError);
    }
  });

  it("only custom pages can be deleted", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensurePolicyPage(tenantId, "about", audit);
    await expect(deleteCustomPage(tenantId, id, audit)).rejects.toBeInstanceOf(NotACustomPageError);
  });

  it("the preview draft is the saved draft, else the published document", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensurePolicyPage(tenantId, "about", audit);
    const draft = (await getPageForEditor(tenantId, id)).draft;
    await savePageDraft(tenantId, id, { ...draft, titleEn: "Who we are" }, audit);
    expect((await getPageDraft(tenantId, "about"))?.doc.titleEn).toBe("Who we are");
    expect(await getPageDraft(tenantId, "missing")).toBeNull();
  });

  it("list statuses distinguish draft, published and changed", async () => {
    const { tenantId, audit } = await setup();
    const id = await ensurePolicyPage(tenantId, "terms", audit);
    const draft = (await getPageForEditor(tenantId, id)).draft;
    await publishPage(tenantId, id, audit, draft);
    expect((await listPages(tenantId))[0].status).toBe("published");
    await savePageDraft(tenantId, id, { ...draft, titleEn: "Terms" }, audit);
    expect((await listPages(tenantId))[0].status).toBe("changed");
  });

  it("another store's page id is not found", async () => {
    const a = await setup();
    const b = await setup();
    const id = await ensureHomePage(a.tenantId, a.audit);
    await expect(getPageForEditor(b.tenantId, id)).rejects.toBeInstanceOf(PageNotFoundError);
    await expect(publishPage(b.tenantId, id, b.audit, defaultDocument("home"))).rejects.toBeInstanceOf(PageNotFoundError);
  });
});

describe("storefront_pages RLS", () => {
  it("isolates rows per tenant and fails closed outside withTenant", async () => {
    const a = await setup();
    const b = await setup();
    await ensureHomePage(a.tenantId, a.audit);
    expect(await withTenant(a.tenantId, (tx) => tx.select().from(storefrontPages))).toHaveLength(1);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(storefrontPages))).toHaveLength(0);
    expect(await db.select().from(storefrontPages)).toHaveLength(0);
  });

  it("a write for another tenant is refused by the policy", async () => {
    const a = await setup();
    const b = await setup();
    await expect(withTenant(a.tenantId, (tx) => tx.insert(storefrontPages).values({ tenantId: b.tenantId, kind: "home", slug: "home" })))
      .rejects.toThrow();
  });
});

describe("plan gating (via entitlements)", () => {
  async function toPlan(tenantId: string, key: string) {
    const [plan] = await db.select().from(plans).where(eq(plans.key, key));
    await db.update(subscriptions).set({ planId: plan.id }).where(eq(subscriptions.tenantId, tenantId));
  }

  it("on Free, the home layout and policy pages publish; custom pages are refused", async () => {
    const { tenantId, audit } = await setup("basic");
    const home = await ensureHomePage(tenantId, audit);
    await publishPage(tenantId, home, audit, defaultDocument("home"));
    const returns = await ensurePolicyPage(tenantId, "returns", audit);
    await publishPage(tenantId, returns, audit, (await getPageForEditor(tenantId, returns)).draft);
    await expect(createCustomPage(tenantId, { slug: "story", titleEn: "Story", titleAr: "" }, audit)).rejects.toBeInstanceOf(FeatureNotAvailableError);
    expect(await listPages(tenantId)).toHaveLength(2);
  });

  it("caps custom pages at the plan's limit", async () => {
    const { tenantId, audit } = await setup();
    await withTenant(tenantId, (tx) => tx.insert(storefrontPages).values(
      Array.from({ length: 20 }, (_, i) => ({ tenantId, kind: "custom", slug: `page-${i}` }))));
    await expect(createCustomPage(tenantId, { slug: "one-more", titleEn: "X", titleAr: "" }, audit)).rejects.toBeInstanceOf(CustomPageLimitError);
  });

  it("two creates racing at one below the limit end at the limit, not over it", async () => {
    const { tenantId, audit } = await setup();
    await withTenant(tenantId, (tx) => tx.insert(storefrontPages).values(
      Array.from({ length: 19 }, (_, i) => ({ tenantId, kind: "custom", slug: `page-${i}` }))));
    const results = await Promise.allSettled([
      createCustomPage(tenantId, { slug: "race-a", titleEn: "A", titleAr: "" }, audit),
      createCustomPage(tenantId, { slug: "race-b", titleEn: "B", titleAr: "" }, audit),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected");
    expect(refused?.status === "rejected" && refused.reason).toBeInstanceOf(CustomPageLimitError);
    const custom = await withTenant(tenantId, (tx) => tx.select().from(storefrontPages).where(eq(storefrontPages.kind, "custom")));
    expect(custom).toHaveLength(20);
  });

  it("after a downgrade a published custom page keeps rendering, but cannot be edited or republished; it can be taken down", async () => {
    const { tenantId, audit } = await setup();
    const id = await createCustomPage(tenantId, { slug: "story", titleEn: "Story", titleAr: "" }, audit);
    const { draft } = await getPageForEditor(tenantId, id);
    await publishPage(tenantId, id, audit, draft);
    await toPlan(tenantId, "basic");
    expect((await getPublishedPage(tenantId, "story"))?.doc.titleEn).toBe("Story");
    await expect(savePageDraft(tenantId, id, { ...draft, titleEn: "New" }, audit)).rejects.toBeInstanceOf(FeatureNotAvailableError);
    await expect(publishPage(tenantId, id, audit, draft)).rejects.toBeInstanceOf(FeatureNotAvailableError);
    await expect(revertPage(tenantId, id, audit)).rejects.toBeInstanceOf(FeatureNotAvailableError);
    await unpublishPage(tenantId, id, audit);
    expect(await getPublishedPage(tenantId, "story")).toBeNull();
    await deleteCustomPage(tenantId, id, audit);
  });
});
