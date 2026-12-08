import { eq } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { storedPageDocument } from "@/server/pages/sections";
import { landingPages } from "./schema";

/**
 * A product is being deleted (#239): its landing pages are kept, not
 * cascaded away. Each one is taken off the storefront and detached from the
 * product (`product_id` null — the dashboard lists it as needing a product),
 * with a `landing.product_removed` event, on the deleting transaction. There
 * is nothing to revert to: the product it sold is gone. Orders placed on the
 * page keep their `landing_page_id` (no foreign key there to cascade).
 *
 * Kept apart from `./service` so the catalog can call it without importing
 * the landing service's own dependencies.
 */
export async function releaseLandingPagesOfProduct(tx: Tx, tenantId: string, productId: string, audit?: AuditActorInput): Promise<number> {
  const rows = await tx.select().from(landingPages).where(eq(landingPages.productId, productId)).for("update");
  for (const row of rows) {
    const before = storedPageDocument(row.published, "landing");
    await tx.update(landingPages).set({
      productId: null, published: null, previous: null, draft: row.draft ?? before,
      ...(before ? { publishedAt: new Date(), publishedBy: audit?.actorUserId ?? null } : {}),
      updatedAt: new Date(),
    }).where(eq(landingPages.id, row.id));
    await recordAuditEvent({
      tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint(),
    }, {
      action: "landing.product_removed", entityType: "landing_page", entityId: row.id,
      summary: `Landing page ${before ? "unpublished" : "detached"}: its product was deleted (${row.slug})`,
      metadata: { slug: row.slug, productId, wasPublished: before !== null, before, roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
  }
  return rows.length;
}
