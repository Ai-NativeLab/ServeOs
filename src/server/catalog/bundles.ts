/**
 * Bundles (conversion spec §3): a product with component rows. The bundle
 * product's price is the bundle price; what is sold — order lines, stock,
 * recipes, fiscal lines — is its components. The money is `@/lib/bundles`.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { isUuid } from "@/lib/uuid";
import { products, productVariants, modifierGroups, productBundleComponents, type ProductBundleComponent } from "./schema";
import { BundleValidationError } from "./errors";
import { bumpCatalogVersion } from "./version";

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

export type BundleComponentInput = { productId: string; variantId?: string | null; quantity: number };

export const MIN_BUNDLE_COMPONENTS = 2;
export const MAX_BUNDLE_COMPONENTS = 10;
const MAX_COMPONENT_QUANTITY = 99;

/**
 * Whether a bundle component needs a choice a bundle line cannot carry (a
 * bundle line has no options): a required modifier group, or variants when
 * the bundle names none. Checked when the bundle is saved AND every time it
 * is shown or sold, since a component can gain either later (review #237).
 */
export function componentNeedsChoice(c: { variantId: string | null | undefined; activeVariants: number; requiredGroups: number }): boolean {
  return c.requiredGroups > 0 || (c.activeVariants > 0 && !c.variantId);
}

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

/** Everything a bundle line needs to be sellable (spec §3), checked on save. */
async function assertSellableBundle(tx: Tx, bundleProductId: string, components: BundleComponentInput[]): Promise<void> {
  if (!isUuid(bundleProductId)) throw new BundleValidationError("unknown bundle product");
  if (components.length < MIN_BUNDLE_COMPONENTS || components.length > MAX_BUNDLE_COMPONENTS) {
    throw new BundleValidationError(`a bundle has ${MIN_BUNDLE_COMPONENTS}–${MAX_BUNDLE_COMPONENTS} components`);
  }
  for (const c of components) {
    if (!isUuid(c.productId) || (c.variantId != null && !isUuid(c.variantId))) throw new BundleValidationError("unknown component");
    if (!Number.isInteger(c.quantity) || c.quantity < 1 || c.quantity > MAX_COMPONENT_QUANTITY) {
      throw new BundleValidationError(`a component quantity is a whole number from 1 to ${MAX_COMPONENT_QUANTITY}`);
    }
    if (c.productId === bundleProductId) throw new BundleValidationError("a bundle cannot contain itself");
  }
  const [bundle] = await tx.select().from(products).where(eq(products.id, bundleProductId)).limit(1);
  if (!bundle) throw new BundleValidationError("unknown bundle product");
  if (bundle.trackStock) throw new BundleValidationError("a bundle's stock is its components': turn off stock tracking on the bundle");
  if (bundle.unitOfMeasure) throw new BundleValidationError("a product sold by measure cannot be a bundle");
  const [bundleGroup] = await tx.select({ id: modifierGroups.id }).from(modifierGroups).where(eq(modifierGroups.productId, bundleProductId)).limit(1);
  const [bundleVariant] = await tx.select({ id: productVariants.id }).from(productVariants).where(eq(productVariants.productId, bundleProductId)).limit(1);
  if (bundleGroup || bundleVariant) throw new BundleValidationError("a bundle has no options or variants of its own");
  // No nesting either way: the bundle is nobody's component, no component is a bundle.
  const [asComponent] = await tx.select({ id: productBundleComponents.id }).from(productBundleComponents)
    .where(eq(productBundleComponents.componentProductId, bundleProductId)).limit(1);
  if (asComponent) throw new BundleValidationError("this product is a component of another bundle");

  const ids = [...new Set(components.map((c) => c.productId))];
  const rows = await tx.select().from(products).where(inArray(products.id, ids));
  if (rows.length !== ids.length) throw new BundleValidationError("unknown component");
  const nested = await tx.select({ id: productBundleComponents.id }).from(productBundleComponents)
    .where(inArray(productBundleComponents.bundleProductId, ids)).limit(1);
  if (nested.length > 0) throw new BundleValidationError("a bundle cannot contain another bundle");
  const required = await tx.select({ productId: modifierGroups.productId }).from(modifierGroups)
    .where(and(inArray(modifierGroups.productId, ids), eq(modifierGroups.required, true)));
  const variants = await tx.select().from(productVariants)
    .where(and(inArray(productVariants.productId, ids), eq(productVariants.isActive, true)));
  for (const c of components) {
    const product = rows.find((r) => r.id === c.productId)!;
    if (product.unitOfMeasure) throw new BundleValidationError("a product sold by measure cannot be a component");
    const own = variants.filter((v) => v.productId === c.productId);
    if (own.length === 0 && c.variantId) throw new BundleValidationError("unknown component variant");
    if (c.variantId && !own.some((v) => v.id === c.variantId)) throw new BundleValidationError(`choose a variant of ${product.nameEn}`);
    if (componentNeedsChoice({ variantId: c.variantId, activeVariants: own.length, requiredGroups: required.filter((g) => g.productId === c.productId).length })) {
      throw new BundleValidationError(own.length > 0 && !c.variantId
        ? `choose a variant of ${product.nameEn}`
        : "a component with a required choice cannot be in a bundle");
    }
  }
}

/** Sets (replaces) a bundle's components. Audited as `bundle.components_set`. */
export async function setBundleComponents(
  tenantId: string, bundleProductId: string, components: BundleComponentInput[], audit?: AuditActorInput,
): Promise<ProductBundleComponent[]> {
  return withTenant(tenantId, async (tx) => {
    await assertSellableBundle(tx, bundleProductId, components);
    await tx.delete(productBundleComponents).where(eq(productBundleComponents.bundleProductId, bundleProductId));
    const rows = await tx.insert(productBundleComponents).values(components.map((c, i) => ({
      tenantId, bundleProductId, componentProductId: c.productId, componentVariantId: c.variantId ?? null,
      quantity: c.quantity, sortOrder: i,
    }))).returning();
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "bundle.components_set", entityType: "product", entityId: bundleProductId,
      summary: `Bundle components set (${components.length})`,
      metadata: { components: components.map((c) => ({ productId: c.productId, variantId: c.variantId ?? null, quantity: c.quantity })), roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
    await bumpCatalogVersion(tenantId, tx);
    return rows;
  });
}

/** Turns a bundle back into a plain product. Audited as `bundle.removed`. */
export async function removeBundle(tenantId: string, bundleProductId: string, audit?: AuditActorInput): Promise<void> {
  if (!isUuid(bundleProductId)) return;
  await withTenant(tenantId, async (tx) => {
    const removed = await tx.delete(productBundleComponents).where(eq(productBundleComponents.bundleProductId, bundleProductId)).returning();
    if (removed.length === 0) return;
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "bundle.removed", entityType: "product", entityId: bundleProductId,
      summary: "Bundle removed (the product is sold on its own again)",
      metadata: { components: removed.length, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
    await bumpCatalogVersion(tenantId, tx);
  });
}

export type BundleDefinition = {
  bundleProductId: string;
  components: { productId: string; variantId: string | null; quantity: number }[];
};

/** Bundle definitions for the given product ids (those that are bundles), on
 *  the caller's transaction — `placeOrder` and the menu builder use this. */
export async function loadBundleDefinitionsTx(tx: Tx, productIds?: string[]): Promise<Map<string, BundleDefinition>> {
  const ids = productIds ? [...new Set(productIds.filter(isUuid))] : undefined;
  if (ids && ids.length === 0) return new Map();
  const rows = await tx.select().from(productBundleComponents)
    .where(ids ? inArray(productBundleComponents.bundleProductId, ids) : undefined)
    .orderBy(asc(productBundleComponents.bundleProductId), asc(productBundleComponents.sortOrder));
  const out = new Map<string, BundleDefinition>();
  for (const r of rows) {
    const def = out.get(r.bundleProductId) ?? { bundleProductId: r.bundleProductId, components: [] };
    def.components.push({ productId: r.componentProductId, variantId: r.componentVariantId, quantity: r.quantity });
    out.set(r.bundleProductId, def);
  }
  return out;
}

export async function listBundles(tenantId: string): Promise<BundleDefinition[]> {
  return withTenant(tenantId, async (tx) => [...(await loadBundleDefinitionsTx(tx)).values()]);
}
