import { createHash } from "node:crypto";
import { and, asc, count, eq, isNotNull, like, lt, sql } from "drizzle-orm";
import { orders } from "@/server/ordering/schema";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { tenants } from "@/server/tenancy/schema";
import { products } from "@/server/catalog/schema";
import { getCapabilities, type VerticalId } from "@/server/verticals";
import { isValidCustomSlug, mediaBaseFor, InvalidPageSlugError, NoPageDraftError, NothingToRevertPageError, PageNotPublishedError } from "@/server/pages";
import { parsePageDocument, sectionChanges, storedPageDocument, withAllowedImages, type PageDocument } from "@/server/pages/sections";
import { createI18n } from "@/lib/i18n";
import { landingPages, landingPageViews, type LandingPageRow } from "./schema";
import { InvalidLandingError, LandingNotFoundError, LandingPagesUnavailableError, LandingNeedsProductError, LandingPrescriptionProductError, LandingSlugTakenError } from "./errors";

export type LandingStatus = "draft" | "published" | "changed";
/**
 * Why a page is not shown to shoppers whatever its status: its product is
 * prescription-only, or was deleted (the page needs a product).
 */
export type LandingBlock = "prescription" | "needs_product" | null;
export type LandingSummary = {
  id: string; slug: string; productId: string | null; productName: string; titleEn: string; titleAr: string;
  status: LandingStatus; publishedAt: Date | null; views: number; orders: number; blocked: LandingBlock;
};
export type LandingEditorState = {
  id: string; slug: string; productId: string | null;
  draft: PageDocument; draftSaved: boolean; published: PageDocument | null;
  publishedAt: Date | null; canRevert: boolean; views: number;
};
export type ServedLanding = { id: string; slug: string; productId: string; doc: PageDocument };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

/** The `landingPages` vertical capability (#239) — the only switch for the feature. */
export async function landingPagesEnabled(tenantId: string): Promise<boolean> {
  // tenants is a control table (no RLS) → plain db, as the tenancy service does.
  const [t] = await db.select({ vertical: tenants.vertical }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  return t ? getCapabilities(t.vertical as VerticalId).landingPages : false;
}

async function assertEnabled(tenantId: string): Promise<void> {
  if (!(await landingPagesEnabled(tenantId))) throw new LandingPagesUnavailableError();
}

function validate(tenantId: string, input: unknown): PageDocument {
  const r = parsePageDocument(input, { kind: "landing", mediaBase: mediaBaseFor(tenantId) });
  if (!r.ok) throw new InvalidLandingError(r.errors);
  return r.value;
}

function guardId(id: string): void {
  if (typeof id !== "string" || !UUID.test(id)) throw new LandingNotFoundError();
}

async function readRow(tx: Tx, id: string, lock = false): Promise<LandingPageRow> {
  const q = tx.select().from(landingPages).where(eq(landingPages.id, id)).limit(1);
  const [row] = lock ? await q.for("update") : await q;
  if (!row) throw new LandingNotFoundError();
  return row;
}

function statusOf(row: LandingPageRow): LandingStatus {
  const published = storedPageDocument(row.published, "landing");
  if (!published) return "draft";
  const draft = storedPageDocument(row.draft, "landing");
  return draft && JSON.stringify(draft) !== JSON.stringify(published) ? "changed" : "published";
}

function revertTargetOf(row: LandingPageRow): { doc: PageDocument | null } | null {
  const prev = row.previous as { doc?: unknown } | null;
  if (!prev || typeof prev !== "object" || !("doc" in prev)) return null;
  if (prev.doc === null) return { doc: null };
  const doc = storedPageDocument(prev.doc, "landing");
  return doc ? { doc } : null;
}

/** The order form block's button label in the shopper's language (falling back to the other one); "" = none set. */
export function orderFormButtonLabel(doc: PageDocument, locale: "en" | "ar"): string {
  const form = doc.sections.find((s) => s.type === "order_form");
  return form?.type === "order_form" ? createI18n(locale).text(form.settings.buttonLabelEn, form.settings.buttonLabelAr) : "";
}

/** The blocks a new landing page starts with: the product's hero, benefits, the order form and the phone buy bar. */
export function defaultLandingDocument(product: { nameEn: string; nameAr: string }): PageDocument {
  const en = createI18n("en").t;
  const ar = createI18n("ar").t;
  return {
    v: 1, titleEn: product.nameEn, titleAr: product.nameAr,
    sections: [
      { id: "hero0000", type: "gallery_hero", hidden: false, settings: { headlineEn: product.nameEn, headlineAr: product.nameAr, subheadlineEn: "", subheadlineAr: "", imageUrls: [] } },
      { id: "benefit0", type: "benefits", hidden: false, settings: { headingEn: "", headingAr: "", items: [] } },
      { id: "order000", type: "order_form", hidden: false, settings: { headingEn: en("landing.orderNow"), headingAr: ar("landing.orderNow"), buttonLabelEn: "", buttonLabelAr: "" } },
      { id: "buybar00", type: "buy_bar", hidden: false, settings: { labelEn: en("landing.buyNow"), labelAr: ar("landing.buyNow") } },
    ],
  } as PageDocument;
}

/**
 * Prescription-only medicines are never advertised on a landing page (#239):
 * one cannot be created, published, reverted to or copied for them, and a
 * page whose product becomes prescription-only stops being served.
 */
async function assertProductAdvertisable(tx: Tx, productId: string | null): Promise<void> {
  if (!productId) throw new LandingNeedsProductError();
  const [p] = await tx.select({ rx: products.requiresPrescription }).from(products).where(eq(products.id, productId)).limit(1);
  if (p?.rx) throw new LandingPrescriptionProductError();
}

async function slugTaken(tx: Tx, slug: string): Promise<boolean> {
  const [row] = await tx.select({ id: landingPages.id }).from(landingPages).where(eq(landingPages.slug, slug)).limit(1);
  return Boolean(row);
}

/** A new, unpublished landing page for one of this store's products. */
export async function createLandingPage(tenantId: string, input: { productId: string; slug: string }, audit?: AuditActorInput): Promise<string> {
  await assertEnabled(tenantId);
  const slug = typeof input.slug === "string" ? input.slug.trim() : "";
  if (!isValidCustomSlug(slug)) throw new InvalidPageSlugError(slug);
  if (typeof input.productId !== "string" || !UUID.test(input.productId)) throw new LandingNotFoundError();
  return withTenant(tenantId, async (tx) => {
    const [product] = await tx.select({ id: products.id, nameEn: products.nameEn, nameAr: products.nameAr, rx: products.requiresPrescription })
      .from(products).where(eq(products.id, input.productId)).limit(1);
    // RLS scopes the read: another store's product is simply not found.
    if (!product) throw new LandingNotFoundError();
    if (product.rx) throw new LandingPrescriptionProductError();
    if (await slugTaken(tx, slug)) throw new LandingSlugTakenError(slug);
    const [row] = await tx.insert(landingPages)
      .values({ tenantId, productId: product.id, slug, draft: defaultLandingDocument(product) })
      .returning({ id: landingPages.id });
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "landing.created", entityType: "landing_page", entityId: row.id,
      summary: `Landing page created (${slug})`, metadata: { slug, productId: product.id, roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
    return row.id;
  });
}

export async function getLandingForEditor(tenantId: string, id: string): Promise<LandingEditorState> {
  guardId(id);
  const row = await withTenant(tenantId, (tx) => readRow(tx, id));
  const saved = storedPageDocument(row.draft, "landing");
  const published = storedPageDocument(row.published, "landing");
  const draft = saved ?? published;
  if (!draft) throw new LandingNotFoundError();
  return {
    id: row.id, slug: row.slug, productId: row.productId, draft, draftSaved: saved !== null, published,
    publishedAt: row.publishedAt, canRevert: revertTargetOf(row) !== null, views: row.viewCount,
  };
}

export async function saveLandingDraft(tenantId: string, id: string, input: unknown, audit?: AuditActorInput): Promise<PageDocument> {
  guardId(id);
  await assertEnabled(tenantId);
  const doc = validate(tenantId, input);
  return withTenant(tenantId, async (tx) => {
    const row = await readRow(tx, id);
    await tx.update(landingPages).set({ draft: doc, updatedAt: new Date() }).where(eq(landingPages.id, id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "landing.draft_saved", entityType: "landing_page", entityId: id,
      summary: `Landing page draft saved (${row.slug})`,
      metadata: { slug: row.slug, blocks: doc.sections.length, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
    return doc;
  });
}

/** Makes the draft (or the editor's document, saved first in the same transaction) live. */
export async function publishLanding(tenantId: string, id: string, audit?: AuditActorInput, input?: unknown): Promise<PageDocument> {
  guardId(id);
  await assertEnabled(tenantId);
  const given = input === undefined ? null : validate(tenantId, input);
  return withTenant(tenantId, async (tx) => {
    const row = await readRow(tx, id, true);
    await assertProductAdvertisable(tx, row.productId);
    const draft = given ?? storedPageDocument(row.draft, "landing");
    if (!draft) throw new NoPageDraftError();
    if (given) {
      await recordAuditEvent(auditCtx(tenantId, audit), {
        action: "landing.draft_saved", entityType: "landing_page", entityId: id,
        summary: `Landing page draft saved (${row.slug})`,
        metadata: { slug: row.slug, blocks: given.sections.length, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
      }, tx);
    }
    const before = storedPageDocument(row.published, "landing");
    await tx.update(landingPages).set({
      draft, published: draft, previous: { doc: before },
      publishedAt: new Date(), publishedBy: audit?.actorUserId ?? null, updatedAt: new Date(),
    }).where(eq(landingPages.id, id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "landing.published", entityType: "landing_page", entityId: id,
      summary: `Landing page published (${row.slug})`,
      metadata: { slug: row.slug, before, after: draft, changes: sectionChanges(before, draft), roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
    return draft;
  });
}

export async function revertLanding(tenantId: string, id: string, audit?: AuditActorInput): Promise<PageDocument | null> {
  guardId(id);
  await assertEnabled(tenantId);
  return withTenant(tenantId, async (tx) => {
    const row = await readRow(tx, id, true);
    const target = revertTargetOf(row);
    if (!target) throw new NothingToRevertPageError();
    if (target.doc) await assertProductAdvertisable(tx, row.productId);
    const before = storedPageDocument(row.published, "landing");
    await tx.update(landingPages).set({
      published: target.doc, draft: target.doc ?? row.draft, previous: null,
      publishedAt: new Date(), publishedBy: audit?.actorUserId ?? null, updatedAt: new Date(),
    }).where(eq(landingPages.id, id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "landing.reverted", entityType: "landing_page", entityId: id,
      summary: `Landing page reverted (${row.slug})`,
      metadata: { slug: row.slug, before, after: target.doc, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
    return target.doc;
  });
}

/** Takes a landing page down (revertible). Allowed even without the capability — it removes, never adds. */
export async function unpublishLanding(tenantId: string, id: string, audit?: AuditActorInput): Promise<void> {
  guardId(id);
  await withTenant(tenantId, async (tx) => {
    const row = await readRow(tx, id, true);
    const before = storedPageDocument(row.published, "landing");
    if (!before) throw new PageNotPublishedError();
    await tx.update(landingPages).set({
      published: null, previous: { doc: before }, draft: row.draft ?? before,
      publishedAt: new Date(), publishedBy: audit?.actorUserId ?? null, updatedAt: new Date(),
    }).where(eq(landingPages.id, id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "landing.unpublished", entityType: "landing_page", entityId: id,
      summary: `Landing page unpublished (${row.slug})`,
      metadata: { slug: row.slug, before, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
  });
}

/** A copy of a landing page (its draft, else its live document) at `<slug>-copy`, `-copy-2`, …; unpublished. */
export async function duplicateLanding(tenantId: string, id: string, audit?: AuditActorInput): Promise<string> {
  guardId(id);
  await assertEnabled(tenantId);
  return withTenant(tenantId, async (tx) => {
    const row = await readRow(tx, id);
    const doc = storedPageDocument(row.draft, "landing") ?? storedPageDocument(row.published, "landing");
    if (!doc) throw new LandingNotFoundError();
    await assertProductAdvertisable(tx, row.productId);
    const stem = `${row.slug.slice(0, 40)}-copy`;
    const used = new Set((await tx.select({ slug: landingPages.slug }).from(landingPages).where(like(landingPages.slug, `${stem}%`))).map((r) => r.slug));
    let slug = stem;
    for (let i = 2; used.has(slug); i++) slug = `${stem}-${i}`;
    const [copy] = await tx.insert(landingPages)
      .values({ tenantId, productId: row.productId, slug, draft: doc })
      .returning({ id: landingPages.id });
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "landing.duplicated", entityType: "landing_page", entityId: copy.id,
      summary: `Landing page duplicated (${row.slug} → ${slug})`,
      metadata: { from: row.id, slug, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
    return copy.id;
  });
}

/** Every landing page with its product, status, view count and the orders placed on it. */
export async function listLandingPages(tenantId: string): Promise<LandingSummary[]> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.select({ row: landingPages, nameEn: products.nameEn, nameAr: products.nameAr, rx: products.requiresPrescription })
      .from(landingPages).leftJoin(products, eq(products.id, landingPages.productId))
      .orderBy(asc(landingPages.slug));
    const orders = await countOrdersByLanding(tx);
    return rows.map(({ row, nameEn, nameAr, rx }) => {
      const doc = storedPageDocument(row.draft, "landing") ?? storedPageDocument(row.published, "landing");
      return {
        id: row.id, slug: row.slug, productId: row.productId, productName: nameEn || nameAr || "",
        titleEn: doc?.titleEn ?? "", titleAr: doc?.titleAr ?? "", status: statusOf(row),
        publishedAt: row.publishedAt, views: row.viewCount, orders: orders.get(row.id) ?? 0,
        blocked: row.productId === null ? "needs_product" : rx ? "prescription" : null,
      };
    });
  });
}

/** Orders placed on each landing page (orders.landing_page_id; RLS scopes it to the store). */
async function countOrdersByLanding(tx: Tx): Promise<Map<string, number>> {
  const rows = await tx.select({ id: orders.landingPageId, n: count() }).from(orders)
    .where(isNotNull(orders.landingPageId)).groupBy(orders.landingPageId);
  return new Map(rows.filter((r) => r.id !== null).map((r) => [r.id as string, Number(r.n)]));
}

/** A page shoppers may be shown: its product exists and is not prescription-only. */
async function servableBySlug(tenantId: string, slug: string): Promise<(LandingPageRow & { productId: string }) | null> {
  if (typeof slug !== "string" || slug.length > 64) return null;
  const [found] = await withTenant(tenantId, (tx) => tx.select({ row: landingPages, rx: products.requiresPrescription })
    .from(landingPages).innerJoin(products, eq(products.id, landingPages.productId))
    .where(eq(landingPages.slug, slug)).limit(1));
  return found && !found.rx && found.row.productId ? { ...found.row, productId: found.row.productId } : null;
}

function served(tenantId: string, row: LandingPageRow & { productId: string }, doc: PageDocument): ServedLanding {
  // Stored images are re-checked on every render (#238's rule).
  return { id: row.id, slug: row.slug, productId: row.productId, doc: withAllowedImages(doc, mediaBaseFor(tenantId)) };
}

/** A live landing page by address; null when unknown, unpublished, or its product is prescription-only. */
export async function getPublishedLanding(tenantId: string, slug: string): Promise<ServedLanding | null> {
  const row = await servableBySlug(tenantId, slug);
  const doc = row ? storedPageDocument(row.published, "landing") : null;
  return row && doc ? served(tenantId, row, doc) : null;
}

/** The document a verified preview renders: the saved draft, else the published one (same product rules). */
export async function getLandingDraftBySlug(tenantId: string, slug: string): Promise<ServedLanding | null> {
  const row = await servableBySlug(tenantId, slug);
  const doc = row ? (storedPageDocument(row.draft, "landing") ?? storedPageDocument(row.published, "landing")) : null;
  return row && doc ? served(tenantId, row, doc) : null;
}

/** Who is looking: the request's client address (first X-Forwarded-For hop) and user agent. */
export type LandingVisitor = { ip: string | null; userAgent: string | null };

/**
 * Crawlers, link-preview fetchers (the card a chat app or social network
 * draws for a shared link) and scripted clients. None of them is a shopper,
 * so none of them is a view.
 */
const NOT_A_SHOPPER = new RegExp([
  "bot", "crawl", "spider", "slurp", "preview", "facebookexternalhit", "facebookcatalog", "meta-externalagent",
  "whatsapp", "telegram", "slack", "discord", "skype", "linkedin", "pinterest", "embedly", "vkshare", "snapchat",
  "lighthouse", "curl/", "wget/", "python-requests", "go-http-client", "okhttp", "node-fetch", "axios/",
].join("|"), "i");

/** Whether a request may count as a view: it has a user agent, and not a bot's or a link preview's. */
export function isCountedVisitor(v: LandingVisitor): boolean {
  const ua = (v.userAgent ?? "").trim();
  return ua.length > 0 && !NOT_A_SHOPPER.test(ua);
}

/**
 * A shopper's view of a landing page, counted at most once per visitor per
 * UTC day (a reload or a second tab is not another view). The visitor is a
 * daily SHA-256 of the page, the day, the address and the user agent; the
 * previous days' keys for the page are dropped as a new one is written.
 * Returns whether this view was counted. Called after the response is sent
 * (`after()` in the /lp route), never on the shopper's path.
 *
 * A counter, not a domain event: it is allowlisted in the audit coverage.
 */
export async function recordLandingView(tenantId: string, id: string, visitor: LandingVisitor, now = new Date()): Promise<boolean> {
  if (!UUID.test(id) || !isCountedVisitor(visitor)) return false;
  const day = now.toISOString().slice(0, 10);
  const key = createHash("sha256").update(`${id}|${day}|${visitor.ip ?? ""}|${(visitor.userAgent ?? "").trim()}`).digest("hex");
  return withTenant(tenantId, async (tx) => {
    const [fresh] = await tx.insert(landingPageViews)
      .values({ tenantId, landingPageId: id, day, visitor: key })
      .onConflictDoNothing()
      .returning({ day: landingPageViews.day });
    if (!fresh) return false;
    await tx.update(landingPages).set({ viewCount: sql`${landingPages.viewCount} + 1` }).where(eq(landingPages.id, id));
    await tx.delete(landingPageViews).where(and(eq(landingPageViews.landingPageId, id), lt(landingPageViews.day, day)));
    return true;
  });
}
