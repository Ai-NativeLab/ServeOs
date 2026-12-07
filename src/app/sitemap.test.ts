import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";

/**
 * `/sitemap.xml` as the route serves it (G2, S9): only the request headers
 * are faked (the proxy sets them); the tenant, its status and its catalog are
 * real. A suspended store's sitemap is empty.
 */
let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));

import sitemap from "./sitemap";

async function store(slug: string, status: "active" | "suspended") {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", status: "active", defaultLocale: "en" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const cat = await createCategory(t.id, { nameEn: "Mains", nameAr: "رئيسي" });
  const p = await createProduct(t.id, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "50", categoryId: cat.id });
  await updateProduct(t.id, p.id, { isPublished: true });
  await db.update(tenants).set({ status }).where(eq(tenants.id, t.id));
}

const onHost = (slug: string) => {
  requestHeaders = new Headers({ "x-surface": "storefront", "x-tenant-slug": slug, host: `${slug}.serveos.tech`, "x-forwarded-proto": "https" });
};

describe("/sitemap.xml", () => {
  beforeEach(() => { requestHeaders = new Headers(); });

  it("lists a live store's canonical URLs", async () => {
    await store("sm-route-live", "active");
    onHost("sm-route-live");
    const urls = (await sitemap()).map((e) => e.url);
    expect(urls).toContain("https://sm-route-live.serveos.tech/p/pizza?lang=en");
    expect((await sitemap())[0].alternates?.languages).toMatchObject({ "x-default": "https://sm-route-live.serveos.tech/?lang=en" });
  });

  it("is empty for a suspended store", async () => {
    await store("sm-route-suspended", "suspended");
    onHost("sm-route-suspended");
    expect(await sitemap()).toEqual([]);
  });

  it("is empty off the storefront surface", async () => {
    requestHeaders = new Headers({ "x-surface": "dashboard", host: "app.serveos.tech" });
    expect(await sitemap()).toEqual([]);
  });
});
