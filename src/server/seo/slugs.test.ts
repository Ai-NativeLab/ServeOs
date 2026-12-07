import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { products, categories } from "@/server/catalog/schema";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { catalogSlugRedirects } from "./schema";
import { setCatalogSlug, resolveCatalogSlug, productSlugById, InvalidSlugError, SlugTakenError } from "./slugs";

async function store(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", status: "active" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const cat = await createCategory(t.id, { nameEn: "Main Dishes", nameAr: "أطباق رئيسية" });
  return { tenantId: t.id, cat };
}

describe("catalog slugs", () => {
  it("gives a new product and category a slug from the English name, suffixed when taken", async () => {
    const { tenantId, cat } = await store("slug-new");
    expect(cat.slug).toBe("main-dishes");
    const a = await createProduct(tenantId, { nameEn: "Koshary", nameAr: "كشري", basePrice: "50", categoryId: cat.id });
    const b = await createProduct(tenantId, { nameEn: "Koshary!", nameAr: "كشري", basePrice: "60", categoryId: cat.id });
    expect([a.slug, b.slug]).toEqual(["koshary", "koshary-2"]);
  });

  it("transliterates an Arabic-only name", async () => {
    const { tenantId, cat } = await store("slug-ar");
    const p = await createProduct(tenantId, { nameEn: "فول", nameAr: "فول بالزيت", basePrice: "20", categoryId: cat.id });
    expect(p.slug).toBe("fwl-balzyt");
  });

  it("keeps the slug when the product is renamed", async () => {
    const { tenantId, cat } = await store("slug-stable");
    const p = await createProduct(tenantId, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "50", categoryId: cat.id });
    const renamed = await updateProduct(tenantId, p.id, { nameEn: "Margherita Pizza" });
    expect(renamed.slug).toBe("pizza");
  });

  it("is unique per tenant, not across tenants", async () => {
    const a = await store("slug-ta");
    const b = await store("slug-tb");
    expect(b.cat.slug).toBe(a.cat.slug);
  });

  it("an explicit change keeps the old slug as a redirect, and is audited", async () => {
    const { tenantId, cat } = await store("slug-change");
    const p = await createProduct(tenantId, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "50", categoryId: cat.id });
    expect(await setCatalogSlug(tenantId, "product", p.id, " Margherita-Large ")).toBe("margherita-large");
    expect(await resolveCatalogSlug(tenantId, "product", "margherita-large")).toEqual({ kind: "live", id: p.id });
    expect(await resolveCatalogSlug(tenantId, "product", "pizza")).toEqual({ kind: "redirect", slug: "margherita-large" });
    // A second change still sends the FIRST slug to the current one.
    await setCatalogSlug(tenantId, "product", p.id, "margherita");
    expect(await resolveCatalogSlug(tenantId, "product", "pizza")).toEqual({ kind: "redirect", slug: "margherita" });
    expect(await resolveCatalogSlug(tenantId, "product", "nope")).toBeNull();
    const events = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "catalog.product.slug_changed")));
    expect(events).toHaveLength(2);
  });

  it("refuses a malformed slug or one another live item uses; a retired slug can be reused", async () => {
    const { tenantId, cat } = await store("slug-refuse");
    const p = await createProduct(tenantId, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "50", categoryId: cat.id });
    const q = await createProduct(tenantId, { nameEn: "Pasta", nameAr: "مكرونة", basePrice: "50", categoryId: cat.id });
    await expect(setCatalogSlug(tenantId, "product", p.id, "Bad Slug!")).rejects.toBeInstanceOf(InvalidSlugError);
    await expect(setCatalogSlug(tenantId, "product", p.id, "../x")).rejects.toBeInstanceOf(InvalidSlugError);
    await expect(setCatalogSlug(tenantId, "product", p.id, "pasta")).rejects.toBeInstanceOf(SlugTakenError);

    await setCatalogSlug(tenantId, "product", p.id, "pizza-classic");
    // "pizza" is retired; a new product may take it, and the redirect goes.
    const fresh = await createProduct(tenantId, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "70", categoryId: cat.id });
    expect(fresh.slug).toBe("pizza");
    expect(await resolveCatalogSlug(tenantId, "product", "pizza")).toEqual({ kind: "live", id: fresh.id });
    expect(await productSlugById(tenantId, q.id)).toBe("pasta");
  });

  it("an insert that brings no slug still gets one (seed scripts, direct inserts)", async () => {
    const { tenantId, cat } = await store("slug-trigger");
    const [row] = await withTenant(tenantId, (tx) => tx.insert(products).values({
      tenantId, categoryId: cat.id, nameEn: "Main Dishes", nameAr: "x", basePrice: "1",
    }).returning());
    expect(row.slug).toBe("main-dishes");
    const [c2] = await withTenant(tenantId, (tx) => tx.insert(categories).values({ tenantId, nameEn: "Main Dishes", nameAr: "x" }).returning());
    expect(c2.slug).toBe("main-dishes-2");
  });

  it("keeps redirects to their tenant (FORCE RLS)", async () => {
    const a = await store("slug-rls-a");
    const b = await store("slug-rls-b");
    await withTenant(a.tenantId, (tx) => tx.insert(catalogSlugRedirects).values({ tenantId: a.tenantId, kind: "category", oldSlug: "x", targetId: a.cat.id }));
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(catalogSlugRedirects))).toHaveLength(0);
    expect(await db.select().from(catalogSlugRedirects)).toHaveLength(0);
    await expect(withTenant(b.tenantId, (tx) => tx.insert(catalogSlugRedirects).values({ tenantId: a.tenantId, kind: "category", oldSlug: "y", targetId: a.cat.id }))).rejects.toThrow();
  });
});

describe("search and sharing overrides", () => {
  it("saves trimmed overrides, clears blanks, refuses over-long text, and is audited", async () => {
    const { setCatalogSeoText, SeoTextTooLongError } = await import("./slugs");
    const { tenantId, cat } = await store("seo-text");
    const p = await createProduct(tenantId, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "50", categoryId: cat.id });
    await setCatalogSeoText(tenantId, "product", p.id, { seoTitleEn: "  Best\u0000 pizza  ", seoTitleAr: "", seoDescriptionEn: "Wood fired" });
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(products).where(eq(products.id, p.id)));
    expect(row).toMatchObject({ seoTitleEn: "Best pizza", seoTitleAr: null, seoDescriptionEn: "Wood fired", seoDescriptionAr: null });
    await expect(setCatalogSeoText(tenantId, "category", cat.id, { seoTitleEn: "x".repeat(71) })).rejects.toBeInstanceOf(SeoTextTooLongError);
    const events = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "catalog.product.seo_updated")));
    expect(events[0].metadata).toMatchObject({ set: ["seoTitleEn", "seoDescriptionEn"] });
  });
});
