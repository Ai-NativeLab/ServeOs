import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { landingPages } from "./schema";
import { landingStore } from "./test-helpers";
import {
  createLandingPage, getLandingForEditor, saveLandingDraft, publishLanding, revertLanding, unpublishLanding,
  duplicateLanding, listLandingPages, getPublishedLanding, getLandingDraftBySlug, recordLandingView,
  LandingNotFoundError, InvalidLandingError, LandingSlugTakenError,
} from "./index";
import { InvalidPageSlugError } from "@/server/pages";

async function events(tenantId: string, action: string) {
  return withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));
}

describe("landing pages", () => {
  it("creates a page from a product with default blocks, audited, not yet live", async () => {
    const { tenantId, productId, audit } = await landingStore();
    const id = await createLandingPage(tenantId, { productId, slug: "clay-mug" }, audit);
    const page = await getLandingForEditor(tenantId, id);
    expect(page.draft.titleEn).toBe("Clay mug");
    expect(page.draft.titleAr).toBe("كوب فخار");
    expect(page.draft.sections.map((s) => s.type)).toEqual(["gallery_hero", "benefits", "order_form", "buy_bar"]);
    expect(page.productId).toBe(productId);
    expect(await getPublishedLanding(tenantId, "clay-mug")).toBeNull();
    expect(await events(tenantId, "landing.created")).toHaveLength(1);
  });

  it("refuses a bad address, a taken one, and a product from another store", async () => {
    const a = await landingStore();
    const b = await landingStore();
    await expect(createLandingPage(a.tenantId, { productId: a.productId, slug: "Bad Slug" }, a.audit)).rejects.toBeInstanceOf(InvalidPageSlugError);
    await createLandingPage(a.tenantId, { productId: a.productId, slug: "mug" }, a.audit);
    await expect(createLandingPage(a.tenantId, { productId: a.productId, slug: "mug" }, a.audit)).rejects.toBeInstanceOf(LandingSlugTakenError);
    await expect(createLandingPage(a.tenantId, { productId: b.productId, slug: "theirs" }, a.audit)).rejects.toBeInstanceOf(LandingNotFoundError);
  });

  it("saves, publishes, reverts and unpublishes like store pages, each audited", async () => {
    const { tenantId, productId, audit } = await landingStore();
    const id = await createLandingPage(tenantId, { productId, slug: "mug" }, audit);
    const { draft } = await getLandingForEditor(tenantId, id);
    await publishLanding(tenantId, id, audit, draft);
    expect((await getPublishedLanding(tenantId, "mug"))?.productId).toBe(productId);
    const edited = { ...draft, titleEn: "The clay mug" };
    await saveLandingDraft(tenantId, id, edited, audit);
    expect((await getPublishedLanding(tenantId, "mug"))?.doc.titleEn).toBe("Clay mug");
    expect((await getLandingDraftBySlug(tenantId, "mug"))?.doc.titleEn).toBe("The clay mug");
    await publishLanding(tenantId, id, audit);
    await revertLanding(tenantId, id, audit);
    expect((await getPublishedLanding(tenantId, "mug"))?.doc.titleEn).toBe("Clay mug");
    await unpublishLanding(tenantId, id, audit);
    expect(await getPublishedLanding(tenantId, "mug")).toBeNull();
    for (const action of ["landing.published", "landing.draft_saved", "landing.reverted", "landing.unpublished"]) {
      expect((await events(tenantId, action)).length, action).toBeGreaterThan(0);
    }
  });

  it("refuses a document without its order form", async () => {
    const { tenantId, productId, audit } = await landingStore();
    const id = await createLandingPage(tenantId, { productId, slug: "mug" }, audit);
    const { draft } = await getLandingForEditor(tenantId, id);
    await expect(saveLandingDraft(tenantId, id, { ...draft, sections: draft.sections.filter((s) => s.type !== "order_form") }, audit))
      .rejects.toBeInstanceOf(InvalidLandingError);
  });

  it("duplicates a page under a fresh address, unpublished", async () => {
    const { tenantId, productId, audit } = await landingStore();
    const id = await createLandingPage(tenantId, { productId, slug: "mug" }, audit);
    await publishLanding(tenantId, id, audit, (await getLandingForEditor(tenantId, id)).draft);
    const copy = await duplicateLanding(tenantId, id, audit);
    const again = await duplicateLanding(tenantId, id, audit);
    expect((await getLandingForEditor(tenantId, copy)).slug).toBe("mug-copy");
    expect((await getLandingForEditor(tenantId, again)).slug).toBe("mug-copy-2");
    expect((await getLandingForEditor(tenantId, copy)).published).toBeNull();
    expect(await events(tenantId, "landing.duplicated")).toHaveLength(2);
  });

  it("counts views; the list shows status and views", async () => {
    const { tenantId, productId, audit } = await landingStore();
    const id = await createLandingPage(tenantId, { productId, slug: "mug" }, audit);
    const phone = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36";
    await recordLandingView(tenantId, id, { ip: "203.0.113.7", userAgent: phone });
    await recordLandingView(tenantId, id, { ip: "198.51.100.2", userAgent: phone });
    const [row] = await listLandingPages(tenantId);
    expect(row).toMatchObject({ id, slug: "mug", productName: "Clay mug", status: "draft", views: 2, orders: 0 });
  });

  it("is isolated per store by RLS and fails closed outside withTenant", async () => {
    const a = await landingStore();
    const b = await landingStore();
    const id = await createLandingPage(a.tenantId, { productId: a.productId, slug: "mug" }, a.audit);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(landingPages))).toHaveLength(0);
    expect(await db.select().from(landingPages)).toHaveLength(0);
    await expect(getLandingForEditor(b.tenantId, id)).rejects.toBeInstanceOf(LandingNotFoundError);
  });
});
