import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createCategory, createProduct, updateProduct, updateCategory } from "@/server/catalog/service";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { products } from "@/server/catalog/schema";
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

    const map = await buildStoreSitemap(t, O, "ar");
    // Exactly the canonical URLs: each page in both languages.
    expect(map.map((e) => e.url)).toEqual([
      `${O}/?lang=ar`, `${O}/?lang=en`, `${O}/c/mains?lang=ar`, `${O}/c/mains?lang=en`,
      `${O}/p/pizza?lang=ar`, `${O}/p/pizza?lang=en`, `${O}/p/pasta?lang=ar`, `${O}/p/pasta?lang=en`,
    ]);
    const languages = { ar: `${O}/p/pizza?lang=ar`, en: `${O}/p/pizza?lang=en`, "x-default": `${O}/p/pizza?lang=ar` };
    expect(map[4].alternates).toEqual({ languages });
    expect(map[5].alternates).toEqual({ languages });
  });

  it("leaves prescription-only medicines out", async () => {
    const t = await store("sm-rx");
    const meds = await createCategory(t, { nameEn: "Medicines", nameAr: "أدوية" });
    const otc = await createProduct(t, { nameEn: "Paracetamol", nameAr: "باراسيتامول", basePrice: "20", categoryId: meds.id });
    const rx = await createProduct(t, { nameEn: "Amoxicillin", nameAr: "أموكسيسيلين", basePrice: "60", categoryId: meds.id });
    await updateProduct(t, otc.id, { isPublished: true });
    await updateProduct(t, rx.id, { isPublished: true });
    await withTenant(t, (tx) => tx.update(products).set({ requiresPrescription: true }).where(eq(products.id, rx.id)));
    const urls = (await buildStoreSitemap(t, O, "en")).map((e) => e.url);
    expect(urls).toContain(`${O}/p/paracetamol?lang=en`);
    expect(urls.some((u) => u.includes("amoxicillin"))).toBe(false);
  });

  it("never lists another store's products", async () => {
    const a = await store("sm-a");
    const b = await store("sm-b");
    const cat = await createCategory(a, { nameEn: "Mains", nameAr: "رئيسي" });
    const p = await createProduct(a, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "50", categoryId: cat.id });
    await updateProduct(a, p.id, { isPublished: true });
    expect((await buildStoreSitemap(b, O, "ar")).map((e) => e.url)).toEqual([`${O}/?lang=ar`, `${O}/?lang=en`]);
  });

  it("stops at the URL limit", async () => {
    const t = await store("sm-cap");
    const cat = await createCategory(t, { nameEn: "Mains", nameAr: "رئيسي" });
    for (const n of ["a", "b", "c"]) {
      const p = await createProduct(t, { nameEn: n, nameAr: n, basePrice: "1", categoryId: cat.id });
      await updateProduct(t, p.id, { isPublished: true });
    }
    // Home (2) + category (2) + two of the three products (4) = 8 URLs.
    const capped = await buildStoreSitemap(t, O, "ar", 9);
    expect(capped).toHaveLength(8);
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
