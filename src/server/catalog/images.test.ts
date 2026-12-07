import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { products, productImages } from "./schema";
import { getProduct, updateProduct, getPublishedMenu, createProduct } from "./service";
import {
  normalizeImageUrl,
  listProductImages, addProductImage, removeProductImage, reorderProductImages, setPrimaryProductImage,
  MAX_PRODUCT_IMAGES, ProductImageError,
} from "./images";
import { seedCatalogTenant, seedProduct } from "./test-fixtures";

const url = (n: number) => `https://cdn.example.com/p/${n}.jpg`;

async function events(tenantId: string, action: string) {
  return withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));
}

describe("product images", () => {
  it("adds images in order; the first is primary and mirrors products.image_url", async () => {
    const { tenantId, category, audit } = await seedCatalogTenant();
    const p = await seedProduct(tenantId, category.id);
    await addProductImage(tenantId, p.id, url(1), audit);
    await addProductImage(tenantId, p.id, url(2), audit);
    const imgs = await listProductImages(tenantId, p.id);
    expect(imgs.map((i) => i.url)).toEqual([url(1), url(2)]);
    expect(imgs.map((i) => i.sortOrder)).toEqual([0, 1]);
    expect((await getProduct(tenantId, p.id)).imageUrl).toBe(url(1));
    expect(await events(tenantId, "catalog.product_image.added")).toHaveLength(2);
  });

  it("reorders, sets primary and removes, keeping image_url in step", async () => {
    const { tenantId, category, audit } = await seedCatalogTenant();
    const p = await seedProduct(tenantId, category.id);
    const a = await addProductImage(tenantId, p.id, url(1));
    const b = await addProductImage(tenantId, p.id, url(2));
    const c = await addProductImage(tenantId, p.id, url(3));

    await reorderProductImages(tenantId, p.id, [c.id, a.id, b.id], audit);
    expect((await listProductImages(tenantId, p.id)).map((i) => i.url)).toEqual([url(3), url(1), url(2)]);
    expect((await getProduct(tenantId, p.id)).imageUrl).toBe(url(3));

    await setPrimaryProductImage(tenantId, p.id, b.id, audit);
    expect((await listProductImages(tenantId, p.id)).map((i) => i.url)).toEqual([url(2), url(3), url(1)]);
    expect((await getProduct(tenantId, p.id)).imageUrl).toBe(url(2));

    await removeProductImage(tenantId, p.id, b.id, audit);
    const left = await listProductImages(tenantId, p.id);
    expect(left.map((i) => i.url)).toEqual([url(3), url(1)]);
    expect(left.map((i) => i.sortOrder)).toEqual([0, 1]);
    expect((await getProduct(tenantId, p.id)).imageUrl).toBe(url(3));

    await removeProductImage(tenantId, p.id, c.id);
    await removeProductImage(tenantId, p.id, a.id);
    expect((await getProduct(tenantId, p.id)).imageUrl).toBeNull();
    expect(await events(tenantId, "catalog.product_image.reordered")).toHaveLength(2);
    expect(await events(tenantId, "catalog.product_image.removed")).toHaveLength(3);
  });

  it("rejects a reorder that is not a permutation of the product's images", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const p = await seedProduct(tenantId, category.id);
    const a = await addProductImage(tenantId, p.id, url(1));
    await addProductImage(tenantId, p.id, url(2));
    await expect(reorderProductImages(tenantId, p.id, [a.id])).rejects.toBeInstanceOf(ProductImageError);
    await expect(reorderProductImages(tenantId, p.id, [a.id, a.id])).rejects.toBeInstanceOf(ProductImageError);
  });

  // Review #9: a root-relative path is accepted only on the demo seed's path,
  // never from a merchant (previously: accepted from anyone).
  it("accepts http(s) URLs from merchants and root-relative paths only for the demo seed", () => {
    expect(normalizeImageUrl("https://cdn.example.com/a.jpg")).toBe("https://cdn.example.com/a.jpg");
    expect(normalizeImageUrl("/marketing/demo/chips.jpg")).toBeNull();
    expect(normalizeImageUrl("/marketing/demo/chips.jpg", { allowSitePaths: true })).toBe("/marketing/demo/chips.jpg");
    for (const bad of ["//evil.example/a.jpg", "/\\evil.example", "javascript:alert(1)", "data:image/png;base64,AA", "relative.jpg", "/a b.jpg"]) {
      expect(normalizeImageUrl(bad), bad).toBeNull();
      expect(normalizeImageUrl(bad, { allowSitePaths: true }), bad).toBeNull();
    }
  });

  it("a merchant cannot add a root-relative image; the seed can, and re-saving a seeded product keeps it", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const p = await seedProduct(tenantId, category.id);
    await expect(addProductImage(tenantId, p.id, "/marketing/demo/chips.jpg")).rejects.toBeInstanceOf(ProductImageError);
    await expect(updateProduct(tenantId, p.id, { imageUrl: "/marketing/demo/chips.jpg" })).rejects.toBeInstanceOf(ProductImageError);
    await expect(createProduct(tenantId, { nameEn: "X", nameAr: "س", basePrice: "1", categoryId: category.id, imageUrl: "/x.jpg" }))
      .rejects.toBeInstanceOf(ProductImageError);

    const seeded = await createProduct(tenantId, { nameEn: "Chips", nameAr: "شيبس", basePrice: "5", categoryId: category.id, imageUrl: "/marketing/demo/chips.jpg" }, undefined, { allowSiteImagePaths: true });
    expect(seeded.imageUrl).toBe("/marketing/demo/chips.jpg");
    // The product form posts the current image back with every save.
    await updateProduct(tenantId, seeded.id, { nameEn: "Chips!", imageUrl: "/marketing/demo/chips.jpg" });
    expect((await listProductImages(tenantId, seeded.id)).map((i) => i.url)).toEqual(["/marketing/demo/chips.jpg"]);
  });

  it(`holds the ${MAX_PRODUCT_IMAGES}-image limit under concurrent uploads (review #8)`, async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const p = await seedProduct(tenantId, category.id);
    const results = await Promise.allSettled(Array.from({ length: MAX_PRODUCT_IMAGES + 4 }, (_, i) => addProductImage(tenantId, p.id, url(100 + i))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(MAX_PRODUCT_IMAGES);
    for (const r of results.filter((x) => x.status === "rejected")) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ reason: "too_many" });
    }
    const imgs = await listProductImages(tenantId, p.id);
    expect(imgs).toHaveLength(MAX_PRODUCT_IMAGES);
    expect(imgs.map((i) => i.sortOrder)).toEqual(Array.from({ length: MAX_PRODUCT_IMAGES }, (_, i) => i));
  });

  it("caps images per product and refuses script and data URLs", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const p = await seedProduct(tenantId, category.id);
    await expect(addProductImage(tenantId, p.id, "javascript:alert(1)")).rejects.toBeInstanceOf(ProductImageError);
    await expect(addProductImage(tenantId, p.id, "data:image/png;base64,AAAA")).rejects.toBeInstanceOf(ProductImageError);
    for (let i = 0; i < MAX_PRODUCT_IMAGES; i++) await addProductImage(tenantId, p.id, url(i));
    await expect(addProductImage(tenantId, p.id, url(99))).rejects.toBeInstanceOf(ProductImageError);
  });

  it("cannot touch another tenant's product images", async () => {
    const a = await seedCatalogTenant();
    const b = await seedCatalogTenant();
    const p = await seedProduct(a.tenantId, a.category.id);
    const img = await addProductImage(a.tenantId, p.id, url(1));
    await expect(addProductImage(b.tenantId, p.id, url(2))).rejects.toThrow();
    await expect(removeProductImage(b.tenantId, p.id, img.id)).rejects.toBeInstanceOf(ProductImageError);
    expect(await listProductImages(a.tenantId, p.id)).toHaveLength(1);
  });

  it("createProduct stores its image as the primary; updateProduct keeps the single-image meaning", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const p = await createProduct(tenantId, { nameEn: "P", nameAr: "ب", basePrice: "5", categoryId: category.id, imageUrl: url(1) });
    expect((await listProductImages(tenantId, p.id)).map((i) => i.url)).toEqual([url(1)]);

    await addProductImage(tenantId, p.id, url(2));
    // A URL already in the gallery is promoted, not duplicated.
    await updateProduct(tenantId, p.id, { imageUrl: url(2) });
    expect((await listProductImages(tenantId, p.id)).map((i) => i.url)).toEqual([url(2), url(1)]);
    // A new URL becomes the primary in front of the rest.
    await updateProduct(tenantId, p.id, { imageUrl: url(3) });
    expect((await listProductImages(tenantId, p.id)).map((i) => i.url)).toEqual([url(3), url(2), url(1)]);
    // null removes the primary only.
    await updateProduct(tenantId, p.id, { imageUrl: null });
    expect((await listProductImages(tenantId, p.id)).map((i) => i.url)).toEqual([url(2), url(1)]);
    expect((await getProduct(tenantId, p.id)).imageUrl).toBe(url(2));
    // Leaving imageUrl out leaves the gallery alone.
    await updateProduct(tenantId, p.id, { nameEn: "Renamed" });
    expect((await listProductImages(tenantId, p.id))).toHaveLength(2);
  });

  it("the published menu carries every image, primary first", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const p = await seedProduct(tenantId, category.id);
    await updateProduct(tenantId, p.id, { isPublished: true });
    await addProductImage(tenantId, p.id, url(1));
    await addProductImage(tenantId, p.id, url(2));
    const menu = await getPublishedMenu(tenantId);
    const mp = menu.categories[0].products[0];
    expect(mp.images).toEqual([url(1), url(2)]);
    expect(mp.imageUrl).toBe(url(1));
  });

  it("isolates product_images per tenant and fails closed outside withTenant", async () => {
    const a = await seedCatalogTenant();
    const b = await seedCatalogTenant();
    const p = await seedProduct(a.tenantId, a.category.id);
    await addProductImage(a.tenantId, p.id, url(1));
    expect(await withTenant(a.tenantId, (tx) => tx.select().from(productImages))).toHaveLength(1);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(productImages))).toHaveLength(0);
    expect(await db.select().from(productImages)).toHaveLength(0);
    await expect(withTenant(b.tenantId, (tx) =>
      tx.insert(productImages).values({ tenantId: a.tenantId, productId: p.id, url: url(9), sortOrder: 5 }))).rejects.toThrow();
  });

  it("the migration backfill turns each existing image_url into a primary image row", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    // A product written the old way: image_url set, no gallery row.
    const [legacy] = await withTenant(tenantId, (tx) => tx.insert(products)
      .values({ tenantId, categoryId: category.id, nameEn: "Old", nameAr: "قديم", basePrice: "3", imageUrl: url(7) }).returning());
    const file = readdirSync("drizzle").filter((f) => f.endsWith(".sql"))
      .map((f) => readFileSync(`drizzle/${f}`, "utf8")).find((s) => s.includes("-- backfill:product_images"));
    expect(file, "migration with the product_images backfill").toBeDefined();
    const block = file!.slice(file!.indexOf("DO $$"), file!.indexOf("END $$;") + "END $$;".length);
    await db.execute(sql.raw(block));
    // Running it twice must not duplicate.
    await db.execute(sql.raw(block));
    const rows = await listProductImages(tenantId, legacy.id);
    expect(rows.map((r) => [r.url, r.sortOrder])).toEqual([[url(7), 0]]);
  });
});
