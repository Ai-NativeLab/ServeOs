import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createCategory, createProduct, updateProduct, updateCategory } from "@/server/catalog/service";
import { buildStoreSitemap, robotsFor } from "./sitemap";

async function store(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", status: "active" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  return t.id;
}
const O = "https://roma.serveos.tech";

describe("store sitemap", () => {
  it("lists the home page, live categories and every published product — nothing else", async () => {
    const t = await store("sm-list");
    const mains = await createCategory(t, { nameEn: "Mains", nameAr: "رئيسي" });
    const empty = await createCategory(t, { nameEn: "Empty", nameAr: "فارغ" });
    const hidden = await createCategory(t, { nameEn: "Hidden", nameAr: "مخفي" });
    const pizza = await createProduct(t, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "50", categoryId: mains.id });
    const pasta = await createProduct(t, { nameEn: "Pasta", nameAr: "مكرونة", basePrice: "40", categoryId: mains.id });
    await createProduct(t, { nameEn: "Draft", nameAr: "مسودة", basePrice: "1", categoryId: mains.id });
    const secret = await createProduct(t, { nameEn: "Secret", nameAr: "سري", basePrice: "1", categoryId: hidden.id });
    for (const p of [pizza, pasta, secret]) await updateProduct(t, p.id, { isPublished: true });
    await updateCategory(t, hidden.id, { isActive: false });
    void empty;

    const map = await buildStoreSitemap(t, O);
    expect(map.map((e) => e.url)).toEqual([`${O}/`, `${O}/c/mains`, `${O}/p/pizza`, `${O}/p/pasta`]);
    expect(map[2].alternates).toEqual({ languages: { ar: `${O}/p/pizza?lang=ar`, en: `${O}/p/pizza?lang=en` } });
  });

  it("never lists another store's products", async () => {
    const a = await store("sm-a");
    const b = await store("sm-b");
    const cat = await createCategory(a, { nameEn: "Mains", nameAr: "رئيسي" });
    const p = await createProduct(a, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "50", categoryId: cat.id });
    await updateProduct(a, p.id, { isPublished: true });
    expect((await buildStoreSitemap(b, O)).map((e) => e.url)).toEqual([`${O}/`]);
  });

  it("stops at the URL limit", async () => {
    const t = await store("sm-cap");
    const cat = await createCategory(t, { nameEn: "Mains", nameAr: "رئيسي" });
    for (const n of ["a", "b", "c"]) {
      const p = await createProduct(t, { nameEn: n, nameAr: n, basePrice: "1", categoryId: cat.id });
      await updateProduct(t, p.id, { isPublished: true });
    }
    expect(await buildStoreSitemap(t, O, 4)).toHaveLength(4);
  });
});

describe("robots per surface", () => {
  it("keeps a store's private pages out and points at its sitemap", () => {
    expect(robotsFor("storefront", O)).toEqual({
      rules: { userAgent: "*", allow: "/", disallow: ["/checkout", "/order/", "/account", "/api/"] },
      sitemap: `${O}/sitemap.xml`,
    });
  });
  it("closes the dashboard and admin hosts entirely", () => {
    expect(robotsFor("dashboard", "https://app.serveos.tech")).toEqual({ rules: { userAgent: "*", disallow: "/" } });
    expect(robotsFor("admin", null)).toEqual({ rules: { userAgent: "*", disallow: "/" } });
  });
  it("leaves the marketing site open", () => {
    expect(robotsFor("marketing", "https://serveos.tech")).toEqual({ rules: { userAgent: "*", allow: "/" } });
  });
});
