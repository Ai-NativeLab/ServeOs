import { and, asc, eq } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { DomainError, type Locale } from "@/shared/errors";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { sanitizeHttpUrl } from "@/lib/safe-url";
import { bumpCatalogVersion } from "./version";
import { productImages, products, type ProductImage } from "./schema";
import { ProductNotFoundError } from "./errors";

/**
 * G9: a product's ordered gallery. Position 0 is the primary image and
 * `products.image_url` mirrors it — rewritten on the same transaction by every
 * function here — so cards, the POS and WhatsApp keep reading one column.
 *
 * Uploads go through `/api/media-upload` unchanged (public `media` bucket,
 * 5 MB, JPG/PNG/WebP/GIF); this module only stores the resulting URLs.
 */

export const MAX_PRODUCT_IMAGES = 8;

/**
 * An http(s) URL. A root-relative path on our own site is accepted only with
 * `allowSitePaths` — the demo seed's committed photos at `/marketing/demo/…`
 * — never from a merchant: such a path means "this host", which differs per
 * surface (a store subdomain, the POS renderer's file://). Anything else —
 * javascript:, data:, protocol-relative `//host`, backslash tricks — is refused.
 */
export function normalizeImageUrl(raw: string, opts: { allowSitePaths?: boolean } = {}): string | null {
  const v = raw.trim();
  if (/^\/(?![\/\\])[^\s\\]*$/.test(v)) return opts.allowSitePaths ? v : null;
  return sanitizeHttpUrl(v);
}

export class ProductImageError extends DomainError {
  readonly code = "product_image_invalid";
  constructor(readonly reason: "bad_url" | "too_many" | "not_found" | "bad_order") {
    super(`Product image: ${reason}`);
    this.name = "ProductImageError";
  }
  messageFor(locale: Locale): string {
    const ar = { bad_url: "رابط صورة غير صالح", too_many: `الحد الأقصى ${MAX_PRODUCT_IMAGES} صور للمنتج`, not_found: "الصورة غير موجودة", bad_order: "ترتيب الصور غير صالح" };
    const en = { bad_url: "That image address is not valid", too_many: `A product can have at most ${MAX_PRODUCT_IMAGES} images`, not_found: "Image not found", bad_order: "Invalid image order" };
    return (locale === "ar" ? ar : en)[this.reason];
  }
}

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}
function auditMeta(audit: AuditActorInput | undefined, extra: Record<string, unknown> = {}) {
  return { roleKey: audit?.roleKey ?? null, ...extra };
}

/**
 * Locks the product row for the rest of the transaction. Every gallery writer
 * takes it before reading the gallery, so concurrent uploads queue one behind
 * another and each sees the previous one's image — the count check before an
 * insert cannot be raced past MAX_PRODUCT_IMAGES.
 */
async function lockProduct(tx: Tx, tenantId: string, productId: string): Promise<void> {
  const [p] = await tx.select({ id: products.id }).from(products)
    .where(and(eq(products.id, productId), eq(products.tenantId, tenantId))).limit(1).for("update");
  if (!p) throw new ProductNotFoundError();
}

async function imagesOnTx(tx: Tx, productId: string): Promise<ProductImage[]> {
  return tx.select().from(productImages).where(eq(productImages.productId, productId))
    .orderBy(asc(productImages.sortOrder), asc(productImages.createdAt));
}

/**
 * Writes positions 0..n-1 in the given order and mirrors the primary onto
 * `products.image_url`. Every mutation ends here, so the two never disagree.
 * Not a domain event of its own: it only ever runs on a caller's transaction,
 * beside that caller's audit event (allowlisted in audit/coverage.ts).
 */
async function writeOrder(tx: Tx, productId: string, ordered: ProductImage[]): Promise<void> {
  for (let i = 0; i < ordered.length; i++) {
    if (ordered[i].sortOrder !== i) {
      await tx.update(productImages).set({ sortOrder: i }).where(eq(productImages.id, ordered[i].id));
    }
  }
  await tx.update(products).set({ imageUrl: ordered[0]?.url ?? null }).where(eq(products.id, productId));
}

export async function listProductImages(tenantId: string, productId: string): Promise<ProductImage[]> {
  return withTenant(tenantId, (tx) => imagesOnTx(tx, productId));
}

/** Appends an image; the first image a product gets becomes its primary. */
export async function addProductImage(tenantId: string, productId: string, rawUrl: string, audit?: AuditActorInput): Promise<ProductImage> {
  const url = normalizeImageUrl(rawUrl);
  if (!url) throw new ProductImageError("bad_url");
  return withTenant(tenantId, async (tx) => {
    await lockProduct(tx, tenantId, productId);
    const current = await imagesOnTx(tx, productId);
    if (current.length >= MAX_PRODUCT_IMAGES) throw new ProductImageError("too_many");
    const [row] = await tx.insert(productImages).values({ tenantId, productId, url, sortOrder: current.length }).returning();
    await writeOrder(tx, productId, [...current, row]);
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "catalog.product_image.added", entityType: "product", entityId: productId,
      summary: `Image added (${current.length + 1} of ${MAX_PRODUCT_IMAGES})`,
      metadata: auditMeta(audit, { imageId: row.id, url, position: current.length }), actorType: audit?.actorType,
    }, tx);
    await bumpCatalogVersion(tenantId, tx);
    return row;
  });
}

export async function removeProductImage(tenantId: string, productId: string, imageId: string, audit?: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await lockProduct(tx, tenantId, productId).catch(() => { throw new ProductImageError("not_found"); });
    const current = await imagesOnTx(tx, productId);
    const target = current.find((i) => i.id === imageId);
    if (!target || target.tenantId !== tenantId) throw new ProductImageError("not_found");
    await tx.delete(productImages).where(eq(productImages.id, imageId));
    await writeOrder(tx, productId, current.filter((i) => i.id !== imageId));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "catalog.product_image.removed", entityType: "product", entityId: productId,
      summary: "Image removed", metadata: auditMeta(audit, { imageId, url: target.url, wasPrimary: target.id === current[0]?.id }),
      actorType: audit?.actorType,
    }, tx);
    await bumpCatalogVersion(tenantId, tx);
  });
}

/** `orderedIds` must name every image of the product exactly once. */
export async function reorderProductImages(tenantId: string, productId: string, orderedIds: string[], audit?: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await lockProduct(tx, tenantId, productId);
    const current = await imagesOnTx(tx, productId);
    const byId = new Map(current.map((i) => [i.id, i]));
    if (orderedIds.length !== current.length || new Set(orderedIds).size !== orderedIds.length || !orderedIds.every((id) => byId.has(id))) {
      throw new ProductImageError("bad_order");
    }
    await writeOrder(tx, productId, orderedIds.map((id) => byId.get(id)!));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "catalog.product_image.reordered", entityType: "product", entityId: productId,
      summary: "Images reordered", metadata: auditMeta(audit, { order: orderedIds }), actorType: audit?.actorType,
    }, tx);
    await bumpCatalogVersion(tenantId, tx);
  });
}

/** Moves one image to the front, keeping the others in their relative order. */
export async function setPrimaryProductImage(tenantId: string, productId: string, imageId: string, audit?: AuditActorInput): Promise<void> {
  const current = await listProductImages(tenantId, productId);
  if (!current.some((i) => i.id === imageId)) throw new ProductImageError("not_found");
  await reorderProductImages(tenantId, productId, [imageId, ...current.filter((i) => i.id !== imageId).map((i) => i.id)], audit);
}

/**
 * The single-image field's meaning, kept for createProduct/updateProduct
 * callers: a URL becomes the primary (promoted if already in the gallery,
 * inserted in front otherwise); `null` removes the current primary. Runs on
 * the caller's transaction, beside the caller's own product event.
 */
export async function applyPrimaryImageUrl(
  tx: Tx, tenantId: string, productId: string, rawUrl: string | null, opts: { allowSitePaths?: boolean } = {},
): Promise<void> {
  await lockProduct(tx, tenantId, productId);
  const current = await imagesOnTx(tx, productId);
  if (rawUrl === null || rawUrl === "") {
    if (current.length === 0) {
      await writeOrder(tx, productId, []);
      return;
    }
    await tx.delete(productImages).where(eq(productImages.id, current[0].id));
    await writeOrder(tx, productId, current.slice(1));
    return;
  }
  // An image already in the gallery is promoted as stored — the product form
  // posts the current image back on every save, including a seeded site path.
  const existing = current.find((i) => i.url === rawUrl.trim());
  if (existing) {
    await writeOrder(tx, productId, [existing, ...current.filter((i) => i.id !== existing.id)]);
    return;
  }
  const url = normalizeImageUrl(rawUrl, opts);
  if (!url) throw new ProductImageError("bad_url");
  const already = current.find((i) => i.url === url);
  if (already) {
    await writeOrder(tx, productId, [already, ...current.filter((i) => i.id !== already.id)]);
    return;
  }
  if (current.length >= MAX_PRODUCT_IMAGES) throw new ProductImageError("too_many");
  const [row] = await tx.insert(productImages).values({ tenantId, productId, url, sortOrder: 0 }).returning();
  await writeOrder(tx, productId, [row, ...current]);
}
