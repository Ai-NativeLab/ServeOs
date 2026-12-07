import { and, eq, like, or, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { DomainError, type Locale } from "@/shared/errors";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { categories, products } from "@/server/catalog/schema";
import { bumpCatalogVersion } from "@/server/catalog/version";
import { baseSlug, isValidSlug, uniqueSlug } from "@/lib/seo/slug";
import { catalogSlugRedirects, type CatalogSlugKind } from "./schema";

/**
 * Product and category slugs (G2, S1–S3): allocation at creation, the
 * merchant's explicit change (which keeps the old slug as a redirect), and
 * resolution of a requested slug to the live item or its redirect.
 */

export class InvalidSlugError extends DomainError {
  readonly code = "invalid_slug";
  constructor() {
    super("Invalid slug");
    this.name = "InvalidSlugError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "الرابط يقبل حروفاً إنجليزية صغيرة وأرقاماً وشرطات فقط (حتى 80 حرفاً)"
      : "Use lower-case letters, digits and single hyphens (up to 80 characters)";
  }
}

export class SlugTakenError extends DomainError {
  readonly code = "slug_taken";
  constructor() {
    super("Slug already in use");
    this.name = "SlugTakenError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "هذا الرابط مستخدم بالفعل" : "Another item already uses this link";
  }
}

const table = (kind: CatalogSlugKind) => (kind === "product" ? products : categories);

/**
 * Serialises slug allocation and changes for one tenant and kind until the
 * caller's transaction ends. Without it two creations of the same name (or two
 * edits to the same slug) both pass the "is it free?" read and the second write
 * hits the unique index — a 500. Catalog writes are rare enough that queueing
 * them per tenant costs nothing noticeable.
 */
async function lockSlugs(tx: Tx, tenantId: string, kind: CatalogSlugKind): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`catalog-slug:${tenantId}:${kind}`}, 0))`);
}

/** Slugs that are not free: every live item's, and every retired one that still redirects. */
async function takenSlugs(tx: Tx, tenantId: string, kind: CatalogSlugKind, base: string): Promise<Set<string>> {
  const t = table(kind);
  const live = await tx.select({ slug: t.slug }).from(t)
    .where(and(eq(t.tenantId, tenantId), or(eq(t.slug, base), like(t.slug, `${base}-%`))));
  const retired = await tx.select({ slug: catalogSlugRedirects.oldSlug }).from(catalogSlugRedirects).where(and(
    eq(catalogSlugRedirects.tenantId, tenantId), eq(catalogSlugRedirects.kind, kind),
    or(eq(catalogSlugRedirects.oldSlug, base), like(catalogSlugRedirects.oldSlug, `${base}-%`)),
  ));
  return new Set([...live, ...retired].map((r) => r.slug));
}

/**
 * The slug a NEW item gets, on the creating transaction: from its English
 * name, else its Arabic name transliterated, else its id; suffixed until no
 * live item of the same kind uses it AND no old link redirects from it (a
 * shared link must keep reaching the item it was shared for). Allocated under
 * the tenant's slug lock, which the creating transaction holds until it
 * commits, so concurrent creations get distinct slugs.
 */
export async function allocateSlug(
  tx: Tx, tenantId: string, kind: CatalogSlugKind, names: { nameEn: string; nameAr: string; id: string },
): Promise<string> {
  const base = baseSlug(names.nameEn, names.nameAr, names.id);
  await lockSlugs(tx, tenantId, kind);
  return uniqueSlug(base, await takenSlugs(tx, tenantId, kind, base));
}

/**
 * The merchant's explicit slug change. The old slug becomes a redirect. A slug
 * another live item uses, or one that still redirects to ANOTHER item, is
 * refused; an item may take back one of its own old slugs (that redirect goes).
 */
export async function setCatalogSlug(
  tenantId: string, kind: CatalogSlugKind, id: string, requested: string, audit?: AuditActorInput,
): Promise<string> {
  const slug = requested.trim().toLowerCase();
  if (!isValidSlug(slug)) throw new InvalidSlugError();
  const t = table(kind);
  return withTenant(tenantId, async (tx) => {
    const [current] = await tx.select({ id: t.id, slug: t.slug, nameEn: t.nameEn }).from(t)
      .where(and(eq(t.id, id), eq(t.tenantId, tenantId))).limit(1);
    if (!current) throw new InvalidSlugError();
    if (current.slug === slug) return slug;
    await lockSlugs(tx, tenantId, kind);
    const [other] = await tx.select({ id: t.id }).from(t).where(and(eq(t.tenantId, tenantId), eq(t.slug, slug))).limit(1);
    if (other) throw new SlugTakenError();
    const ownRedirect = and(
      eq(catalogSlugRedirects.tenantId, tenantId), eq(catalogSlugRedirects.kind, kind), eq(catalogSlugRedirects.oldSlug, slug),
    );
    const [redirect] = await tx.select({ targetId: catalogSlugRedirects.targetId }).from(catalogSlugRedirects).where(ownRedirect).limit(1);
    if (redirect && redirect.targetId !== id) throw new SlugTakenError();
    if (redirect) await tx.delete(catalogSlugRedirects).where(ownRedirect);
    if (current.slug) {
      await tx.insert(catalogSlugRedirects).values({ tenantId, kind, oldSlug: current.slug, targetId: id })
        .onConflictDoUpdate({
          target: [catalogSlugRedirects.tenantId, catalogSlugRedirects.kind, catalogSlugRedirects.oldSlug],
          set: { targetId: id },
        });
    }
    await tx.update(t).set({ slug }).where(and(eq(t.id, id), eq(t.tenantId, tenantId)));
    await recordAuditEvent(
      { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      {
        action: `catalog.${kind}.slug_changed`, entityType: kind, entityId: id,
        summary: `Link for "${current.nameEn}" changed: ${current.slug} → ${slug}`,
        metadata: { before: current.slug, after: slug, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
      },
      tx,
    );
    await bumpCatalogVersion(tenantId, tx);
    return slug;
  });
}

export type SlugResolution = { kind: "live"; id: string } | { kind: "redirect"; slug: string } | null;

/** A requested slug: the live item, the current slug of an item that used to have it, or nothing. */
export async function resolveCatalogSlug(tenantId: string, kind: CatalogSlugKind, requested: string): Promise<SlugResolution> {
  const slug = requested.toLowerCase();
  if (!isValidSlug(slug)) return null;
  const t = table(kind);
  return withTenant(tenantId, async (tx) => {
    const [live] = await tx.select({ id: t.id }).from(t).where(and(eq(t.tenantId, tenantId), eq(t.slug, slug))).limit(1);
    if (live) return { kind: "live", id: live.id };
    const [old] = await tx.select({ targetId: catalogSlugRedirects.targetId }).from(catalogSlugRedirects).where(and(
      eq(catalogSlugRedirects.tenantId, tenantId), eq(catalogSlugRedirects.kind, kind), eq(catalogSlugRedirects.oldSlug, slug),
    )).limit(1);
    if (!old) return null;
    const [target] = await tx.select({ slug: t.slug }).from(t).where(eq(t.id, old.targetId)).limit(1);
    return target ? { kind: "redirect", slug: target.slug } : null;
  });
}

/**
 * Where an old `/?product=<id>` link may go: the product's slug only when it
 * is a page — published, in an active category. An unpublished item's slug
 * is never revealed. (The caller has already checked the store is servable.)
 */
export async function publishedProductSlugById(tenantId: string, productId: string): Promise<string | null> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select({ slug: products.slug }).from(products)
      .innerJoin(categories, eq(categories.id, products.categoryId))
      .where(and(
        eq(products.id, productId), eq(products.tenantId, tenantId),
        eq(products.isPublished, true), eq(categories.isActive, true),
      )).limit(1));
  return row?.slug || null;
}

/** The current slug for a product id, published or not (dashboard use). */
export async function productSlugById(tenantId: string, productId: string): Promise<string | null> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select({ slug: products.slug }).from(products).where(and(eq(products.id, productId), eq(products.tenantId, tenantId))).limit(1));
  return row?.slug || null;
}

export const SEO_TITLE_MAX = 70;
export const SEO_DESCRIPTION_MAX = 160;

export type SeoTextInput = {
  seoTitleEn?: string | null;
  seoTitleAr?: string | null;
  seoDescriptionEn?: string | null;
  seoDescriptionAr?: string | null;
};

export class SeoTextTooLongError extends DomainError {
  readonly code = "seo_text_too_long";
  constructor() {
    super("SEO text too long");
    this.name = "SeoTextTooLongError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `العنوان حتى ${SEO_TITLE_MAX} حرفاً والوصف حتى ${SEO_DESCRIPTION_MAX} حرفاً`
      : `Keep the title to ${SEO_TITLE_MAX} characters and the description to ${SEO_DESCRIPTION_MAX}`;
  }
}

/** The merchant's optional search/preview overrides; blank clears one. */
export async function setCatalogSeoText(
  tenantId: string, kind: CatalogSlugKind, id: string, input: SeoTextInput, audit?: AuditActorInput,
): Promise<void> {
  // Control characters and surrounding space go; the text is otherwise the merchant's.
  const clean = (v: string | null | undefined) => (v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() || null;
  const next = {
    seoTitleEn: clean(input.seoTitleEn), seoTitleAr: clean(input.seoTitleAr),
    seoDescriptionEn: clean(input.seoDescriptionEn), seoDescriptionAr: clean(input.seoDescriptionAr),
  };
  if ([next.seoTitleEn, next.seoTitleAr].some((v) => v && v.length > SEO_TITLE_MAX)
    || [next.seoDescriptionEn, next.seoDescriptionAr].some((v) => v && v.length > SEO_DESCRIPTION_MAX)) {
    throw new SeoTextTooLongError();
  }
  const t = table(kind);
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(t).set(next).where(and(eq(t.id, id), eq(t.tenantId, tenantId))).returning({ nameEn: t.nameEn });
    if (!row) throw new InvalidSlugError();
    await recordAuditEvent(
      { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      {
        action: `catalog.${kind}.seo_updated`, entityType: kind, entityId: id,
        summary: `Search and sharing text for "${row.nameEn}" saved`,
        metadata: { set: Object.entries(next).filter(([, v]) => v !== null).map(([k]) => k), roleKey: audit?.roleKey ?? null },
        actorType: audit?.actorType,
      },
      tx,
    );
  });
}
