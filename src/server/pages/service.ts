import { and, asc, count, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { getPageEntitlements, FeatureNotAvailableError } from "@/server/entitlements";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { storefrontPages, type StorefrontPageRow } from "./schema";
import {
  defaultDocument, parsePageDocument, sectionChanges, storedPageDocument, HOME_SLUG, POLICY_SLUGS,
  type PageDocument, type PageKind, type PolicySlug,
} from "./sections";
import {
  InvalidPageError, InvalidPageSlugError, NoPageDraftError, NotACustomPageError, NothingToRevertPageError,
  PageNotFoundError, PageNotPublishedError, PageSlugTakenError, CustomPageLimitError,
} from "./errors";

/** Custom page addresses: lower-case words joined by dashes, 1–48 characters. */
const CUSTOM_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
/**
 * Never a custom page: the home page, the policies, and every top-level
 * storefront route name — today's and the open branches' (`p` products and
 * `c` categories from the SEO work, `lp` landing pages, `pages` itself) — so
 * an address can never shadow, or be shadowed by, a route if pages ever move.
 */
export const RESERVED_SLUGS: readonly string[] = [
  HOME_SLUG, ...POLICY_SLUGS,
  "p", "c", "lp", "pages", "checkout", "order", "account", "api",
  "dashboard", "admin", "login", "register", "subscribe", "en", "ar",
  "sitemap", "robots", "manifest", "icon", "apple-icon", "favicon", "sw", "_next",
];

export function isValidCustomSlug(slug: string): boolean {
  return CUSTOM_SLUG.test(slug) && !RESERVED_SLUGS.includes(slug);
}

export type PageStatus = "draft" | "published" | "changed";
export type PageSummary = {
  id: string; kind: PageKind; slug: string; titleEn: string; titleAr: string;
  status: PageStatus; publishedAt: Date | null;
};
export type PageEditorState = {
  id: string; kind: PageKind; slug: string;
  /** What the editor starts from: the saved draft, else the published document, else the default. */
  draft: PageDocument;
  draftSaved: boolean;
  published: PageDocument | null;
  publishedAt: Date | null;
  publishedBy: string | null;
  canRevert: boolean;
  /** What a revert would restore (null = not published). Meaningful only when canRevert. */
  revertTarget: PageDocument | null;
};

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

/** Where this store's uploaded images live, when storage is configured. */
export function mediaBaseFor(tenantId: string): string | null {
  const url = process.env.SUPABASE_URL;
  return url ? `${url.replace(/\/+$/, "")}/storage/v1/object/public/media/${tenantId}/` : null;
}

function kindOf(row: StorefrontPageRow): PageKind {
  return row.kind === "home" || row.kind === "policy" ? row.kind : "custom";
}

/**
 * Custom pages need the plan's `customPages` entitlement to be created,
 * edited, published or reverted. Taking one down (unpublish, delete) is
 * always allowed, and a published one keeps rendering after a downgrade.
 * Home sections and policy pages are on every plan.
 */
async function assertKindAllowed(tenantId: string, kind: PageKind): Promise<void> {
  if (kind !== "custom") return;
  if (!(await getPageEntitlements(tenantId)).customPages) throw new FeatureNotAvailableError("custom_pages");
}

function validate(tenantId: string, kind: PageKind, input: unknown): PageDocument {
  const r = parsePageDocument(input, { kind, mediaBase: mediaBaseFor(tenantId) });
  if (!r.ok) throw new InvalidPageError(r.errors);
  return r.value;
}

function revertTargetOf(row: StorefrontPageRow): { doc: PageDocument | null } | null {
  const prev = row.previous as { doc?: unknown } | null;
  if (!prev || typeof prev !== "object" || !("doc" in prev)) return null;
  if (prev.doc === null) return { doc: null };
  const doc = storedPageDocument(prev.doc, kindOf(row));
  return doc ? { doc } : null;
}

async function readRow(tx: Tx, id: string): Promise<StorefrontPageRow> {
  const [row] = await tx.select().from(storefrontPages).where(eq(storefrontPages.id, id)).limit(1);
  if (!row) throw new PageNotFoundError();
  return row;
}

async function lockRow(tx: Tx, id: string): Promise<StorefrontPageRow> {
  const [row] = await tx.select().from(storefrontPages).where(eq(storefrontPages.id, id)).for("update").limit(1);
  if (!row) throw new PageNotFoundError();
  return row;
}

function isUuid(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

function guardId(id: string): void {
  if (typeof id !== "string" || !isUuid(id)) throw new PageNotFoundError();
}

function statusOf(row: StorefrontPageRow): PageStatus {
  const published = storedPageDocument(row.published, kindOf(row));
  if (!published) return "draft";
  const draft = storedPageDocument(row.draft, kindOf(row));
  return draft && JSON.stringify(draft) !== JSON.stringify(published) ? "changed" : "published";
}

/** Every page the store has opened, home first, then policies, then custom pages by address. */
export async function listPages(tenantId: string): Promise<PageSummary[]> {
  const rows = await withTenant(tenantId, (tx) => tx.select().from(storefrontPages).orderBy(asc(storefrontPages.slug)));
  const order = (r: StorefrontPageRow) => (r.kind === "home" ? 0 : r.kind === "policy" ? 1 : 2);
  return rows.sort((a, b) => order(a) - order(b)).map((row) => {
    const doc = storedPageDocument(row.draft, kindOf(row)) ?? storedPageDocument(row.published, kindOf(row));
    return {
      id: row.id, kind: kindOf(row), slug: row.slug, titleEn: doc?.titleEn ?? "", titleAr: doc?.titleAr ?? "",
      status: statusOf(row), publishedAt: row.publishedAt,
    };
  });
}

export async function getPageForEditor(tenantId: string, id: string): Promise<PageEditorState> {
  guardId(id);
  const row = await withTenant(tenantId, (tx) => readRow(tx, id));
  const kind = kindOf(row);
  const saved = storedPageDocument(row.draft, kind);
  const published = storedPageDocument(row.published, kind);
  const target = revertTargetOf(row);
  return {
    id: row.id, kind, slug: row.slug,
    draft: saved ?? published ?? defaultDocument(kind, row.slug),
    draftSaved: saved !== null,
    published,
    publishedAt: row.publishedAt,
    publishedBy: row.publishedBy,
    canRevert: target !== null,
    revertTarget: target?.doc ?? null,
  };
}

/**
 * Creates a page row unless one exists for the slug; returns its id. The
 * draft stays unsaved: the editor starts from the default document.
 */
async function ensurePage(tenantId: string, kind: PageKind, slug: string, audit?: AuditActorInput): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [existing] = await tx.select({ id: storefrontPages.id }).from(storefrontPages)
      .where(eq(storefrontPages.slug, slug)).limit(1);
    if (existing) return existing.id;
    return insertPage(tx, tenantId, kind, slug, audit);
  });
}

/** Inserts the row (unless a concurrent request just did) and records `page.created`, in the caller's transaction. */
async function insertPage(tx: Tx, tenantId: string, kind: PageKind, slug: string, audit?: AuditActorInput, draft?: PageDocument): Promise<string> {
  const [row] = await tx.insert(storefrontPages)
      .values({ tenantId, kind, slug, draft: draft ?? null })
      .onConflictDoNothing()
      .returning({ id: storefrontPages.id });
  if (!row) {
    // A concurrent request created it first.
    const [again] = await tx.select({ id: storefrontPages.id }).from(storefrontPages).where(eq(storefrontPages.slug, slug)).limit(1);
    return again.id;
  }
  await recordAuditEvent(auditCtx(tenantId, audit), {
    action: "page.created", entityType: "page", entityId: row.id,
    summary: `Page created (${slug})`, metadata: { kind, slug, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
  }, tx);
  return row.id;
}

/** The home page's row, created on first open; its editor starts from today's layout. */
export async function ensureHomePage(tenantId: string, audit?: AuditActorInput): Promise<string> {
  return ensurePage(tenantId, "home", HOME_SLUG, audit);
}

export async function ensurePolicyPage(tenantId: string, slug: PolicySlug, audit?: AuditActorInput): Promise<string> {
  if (!(POLICY_SLUGS as readonly string[]).includes(slug)) throw new InvalidPageSlugError(String(slug));
  return ensurePage(tenantId, "policy", slug, audit);
}

export type CustomPageInput = { slug: string; titleEn: string; titleAr: string };

export async function createCustomPage(tenantId: string, input: CustomPageInput, audit?: AuditActorInput): Promise<string> {
  const entitlements = await getPageEntitlements(tenantId);
  if (!entitlements.customPages) throw new FeatureNotAvailableError("custom_pages");
  const slug = typeof input.slug === "string" ? input.slug.trim() : "";
  if (!isValidCustomSlug(slug)) throw new InvalidPageSlugError(slug);
  const draft = validate(tenantId, "custom", { ...defaultDocument("custom"), titleEn: input.titleEn, titleAr: input.titleAr });
  return withTenant(tenantId, async (tx) => {
    // One create at a time per store, so the count below cannot go stale
    // before the insert: two creates racing at 19 end at 20, not 21.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`storefront_custom_pages:${tenantId}`}, 0))`);
    const taken = await tx.select({ id: storefrontPages.id }).from(storefrontPages).where(eq(storefrontPages.slug, slug)).limit(1);
    if (taken.length > 0) throw new PageSlugTakenError(slug);
    const [{ n }] = await tx.select({ n: count() }).from(storefrontPages).where(eq(storefrontPages.kind, "custom"));
    if (n >= entitlements.maxCustomPages) throw new CustomPageLimitError(entitlements.maxCustomPages);
    return insertPage(tx, tenantId, "custom", slug, audit, draft);
  });
}

/** Saves the editor's document as the draft. Not visible to shoppers until published. */
export async function savePageDraft(tenantId: string, id: string, input: unknown, audit?: AuditActorInput): Promise<PageDocument> {
  guardId(id);
  return withTenant(tenantId, async (tx) => {
    const row = await readRow(tx, id);
    await assertKindAllowed(tenantId, kindOf(row));
    const doc = validate(tenantId, kindOf(row), input);
    await tx.update(storefrontPages).set({ draft: doc, updatedAt: new Date() }).where(eq(storefrontPages.id, id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "page.draft_saved", entityType: "page", entityId: id,
      summary: `Page draft saved (${row.slug})`,
      metadata: { slug: row.slug, sections: doc.sections.length, roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
    return doc;
  });
}

/** Drops unpublished edits: the editor goes back to the published document (or the default). */
export async function discardPageDraft(tenantId: string, id: string, audit?: AuditActorInput): Promise<void> {
  guardId(id);
  await withTenant(tenantId, async (tx) => {
    const row = await readRow(tx, id);
    await tx.update(storefrontPages).set({ draft: null, updatedAt: new Date() }).where(eq(storefrontPages.id, id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "page.draft_discarded", entityType: "page", entityId: id,
      summary: `Unpublished page changes discarded (${row.slug})`,
      metadata: { slug: row.slug, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
  });
}

/**
 * Makes the draft live. With `input`, it is validated and saved as the draft
 * first, in the same transaction, so what the editor shows is exactly what
 * goes live. What it replaces becomes the one-step revert target. The row is
 * locked so two concurrent publishes cannot record a stale revert target.
 */
export async function publishPage(tenantId: string, id: string, audit?: AuditActorInput, input?: unknown): Promise<PageDocument> {
  guardId(id);
  return withTenant(tenantId, async (tx) => {
    const row = await lockRow(tx, id);
    const kind = kindOf(row);
    await assertKindAllowed(tenantId, kind);
    const given = input === undefined ? null : validate(tenantId, kind, input);
    const draft = given ?? storedPageDocument(row.draft, kind);
    if (!draft) throw new NoPageDraftError();
    if (given) {
      await recordAuditEvent(auditCtx(tenantId, audit), {
        action: "page.draft_saved", entityType: "page", entityId: id,
        summary: `Page draft saved (${row.slug})`,
        metadata: { slug: row.slug, sections: given.sections.length, roleKey: audit?.roleKey ?? null },
        actorType: audit?.actorType,
      }, tx);
    }
    const before = storedPageDocument(row.published, kind);
    await tx.update(storefrontPages).set({
      draft, published: draft, previous: { doc: before },
      publishedAt: new Date(), publishedBy: audit?.actorUserId ?? null, updatedAt: new Date(),
    }).where(eq(storefrontPages.id, id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "page.published", entityType: "page", entityId: id,
      summary: `Page published (${row.slug})`,
      metadata: { slug: row.slug, kind, before, after: draft, changes: sectionChanges(before, draft), roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
    return draft;
  });
}

/** Restores what the last publish (or unpublish) replaced; the editor's draft follows it. */
export async function revertPage(tenantId: string, id: string, audit?: AuditActorInput): Promise<PageDocument | null> {
  guardId(id);
  return withTenant(tenantId, async (tx) => {
    const row = await lockRow(tx, id);
    await assertKindAllowed(tenantId, kindOf(row));
    const target = revertTargetOf(row);
    if (!target) throw new NothingToRevertPageError();
    const before = storedPageDocument(row.published, kindOf(row));
    await tx.update(storefrontPages).set({
      published: target.doc, draft: target.doc, previous: null,
      publishedAt: new Date(), publishedBy: audit?.actorUserId ?? null, updatedAt: new Date(),
    }).where(eq(storefrontPages.id, id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "page.reverted", entityType: "page", entityId: id,
      summary: `Page reverted (${row.slug})`,
      metadata: { slug: row.slug, before, after: target.doc, changes: target.doc ? sectionChanges(before, target.doc) : [], roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
    return target.doc;
  });
}

/**
 * Takes a page off the storefront (revertible). For the home page this is
 * "return to the original layout": the store renders as it did before
 * sections existed.
 */
export async function unpublishPage(tenantId: string, id: string, audit?: AuditActorInput): Promise<void> {
  guardId(id);
  await withTenant(tenantId, async (tx) => {
    const row = await lockRow(tx, id);
    const before = storedPageDocument(row.published, kindOf(row));
    if (!before) throw new PageNotPublishedError();
    await tx.update(storefrontPages).set({
      published: null, previous: { doc: before },
      publishedAt: new Date(), publishedBy: audit?.actorUserId ?? null, updatedAt: new Date(),
    }).where(eq(storefrontPages.id, id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "page.unpublished", entityType: "page", entityId: id,
      summary: `Page unpublished (${row.slug})`,
      metadata: { slug: row.slug, before, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
  });
}

export async function deleteCustomPage(tenantId: string, id: string, audit?: AuditActorInput): Promise<void> {
  guardId(id);
  await withTenant(tenantId, async (tx) => {
    const row = await lockRow(tx, id);
    if (row.kind !== "custom") throw new NotACustomPageError();
    await tx.delete(storefrontPages).where(eq(storefrontPages.id, id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "page.deleted", entityType: "page", entityId: id,
      summary: `Page deleted (${row.slug})`,
      metadata: { slug: row.slug, published: storedPageDocument(row.published, "custom"), roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
  });
}

/** The live home layout, or null — the store renders exactly as before sections existed. */
export async function getPublishedHome(tenantId: string): Promise<PageDocument | null> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select({ published: storefrontPages.published }).from(storefrontPages).where(eq(storefrontPages.slug, HOME_SLUG)).limit(1));
  return storedPageDocument(row?.published, "home");
}

export type ServedPage = { id: string; kind: PageKind; slug: string; doc: PageDocument };

/** A live policy or custom page by address; null when unknown or unpublished. Never the home page. */
export async function getPublishedPage(tenantId: string, slug: string): Promise<ServedPage | null> {
  if (typeof slug !== "string" || slug === HOME_SLUG || slug.length > 64) return null;
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(storefrontPages).where(eq(storefrontPages.slug, slug)).limit(1));
  if (!row || row.kind === "home") return null;
  const doc = storedPageDocument(row.published, kindOf(row));
  return doc ? { id: row.id, kind: kindOf(row), slug: row.slug, doc } : null;
}

/**
 * The page a preview renders: the saved draft, else the published document,
 * else the default. The caller has already verified the preview link (the
 * theme customizer's preview tokens); this only reads.
 */
export async function getPageDraft(tenantId: string, slug: string): Promise<ServedPage | null> {
  if (typeof slug !== "string" || slug.length > 64) return null;
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(storefrontPages).where(eq(storefrontPages.slug, slug)).limit(1));
  if (!row) return null;
  const kind = kindOf(row);
  const doc = storedPageDocument(row.draft, kind) ?? storedPageDocument(row.published, kind) ?? defaultDocument(kind, row.slug);
  return { id: row.id, kind, slug: row.slug, doc };
}

export type FooterPage = { slug: string; titleEn: string; titleAr: string };

/** Published policy and custom pages for the storefront footer: policies in a fixed order, then custom pages. */
export async function listFooterPages(tenantId: string): Promise<FooterPage[]> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select({ slug: storefrontPages.slug, kind: storefrontPages.kind, published: storefrontPages.published })
      .from(storefrontPages)
      .where(and(isNotNull(storefrontPages.published), inArray(storefrontPages.kind, ["policy", "custom"])))
      .orderBy(asc(storefrontPages.slug)));
  const rank = (r: { kind: string; slug: string }) =>
    r.kind === "policy" ? (POLICY_SLUGS as readonly string[]).indexOf(r.slug) : POLICY_SLUGS.length;
  return rows
    .map((r) => ({ r, doc: storedPageDocument(r.published, r.kind === "policy" ? "policy" : "custom") }))
    .filter((x): x is { r: typeof x.r; doc: PageDocument } => x.doc !== null)
    .sort((a, b) => rank(a.r) - rank(b.r))
    .map(({ r, doc }) => ({ slug: r.slug, titleEn: doc.titleEn, titleAr: doc.titleAr }));
}
