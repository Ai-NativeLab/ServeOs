import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { createCategory, createProduct } from "@/server/catalog/service";
import { getPlanForTenant } from "@/server/subscription/service";
import * as productsRoute from "@/app/api/public/v1/products/route";
import * as productRoute from "@/app/api/public/v1/products/[id]/route";
import * as categoriesRoute from "@/app/api/public/v1/categories/route";
import * as categoryRoute from "@/app/api/public/v1/categories/[id]/route";
import { callRoute, seedStoreWithKey, seedApiKey } from "../test-helpers";

describe("GET /products", () => {
  it("lists this tenant's products with cursor pagination, newest first", async () => {
    const s = await seedStoreWithKey(["products:read"]);
    const [cat] = await withTenant(s.tenantId, (tx) => tx.query.categories.findMany());
    for (let i = 0; i < 4; i++) {
      await createProduct(s.tenantId, { categoryId: cat.id, nameEn: `P${i}`, nameAr: `ب${i}`, basePrice: "10" });
    }
    const other = await seedStoreWithKey(["products:read"]); // another tenant's product must not appear
    void other;

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: Response = await callRoute(productsRoute.GET, { key: s.rawKey, path: `/products?limit=2${cursor ? `&cursor=${cursor}` : ""}` });
      expect(res.status).toBe(200);
      const body: { data: { name_en: string }[]; next_cursor: string | null } = await res.json();
      seen.push(...body.data.map((p: { name_en: string }) => p.name_en));
      cursor = body.next_cursor;
      pages++;
    } while (cursor && pages < 10);
    expect(seen).toEqual(["P3", "P2", "P1", "P0", "Margherita"]);
    expect(pages).toBe(3);
  });

  it("400 for a forged cursor or an out-of-range limit", async () => {
    const s = await seedApiKey(["products:read"]);
    const bad = await callRoute(productsRoute.GET, { key: s.rawKey, path: "/products?cursor=Zm9v" });
    expect((await bad.json()).error.code).toBe("invalid_cursor");
    const lim = await callRoute(productsRoute.GET, { key: s.rawKey, path: "/products?limit=1000" });
    expect(lim.status).toBe(400);
    expect((await lim.json()).error.code).toBe("invalid_parameter");
  });
});

describe("GET /products/{id}", () => {
  it("returns the product with modifier groups; 404 for another tenant's id and for a non-uuid", async () => {
    const a = await seedStoreWithKey(["products:read"]);
    const b = await seedStoreWithKey(["products:read"]);
    const ok = await callRoute(productRoute.GET, { key: a.rawKey, path: `/products/${a.productId}`, params: { id: a.productId } });
    const body = await ok.json();
    expect(body.data).toMatchObject({ id: a.productId, base_price: "100", modifier_groups: [] });
    expect(body.data).not.toHaveProperty("tenant_id");

    const foreign = await callRoute(productRoute.GET, { key: a.rawKey, path: `/products/${b.productId}`, params: { id: b.productId } });
    expect(foreign.status).toBe(404);
    expect((await foreign.json()).error.code).toBe("not_found");
    const junk = await callRoute(productRoute.GET, { key: a.rawKey, path: "/products/xyz", params: { id: "xyz" } });
    expect(junk.status).toBe(404);
  });
});

describe("POST /products", () => {
  it("creates through the catalog service, audited with the key as actor", async () => {
    const s = await seedStoreWithKey(["products:write"]);
    const [cat] = await withTenant(s.tenantId, (tx) => tx.query.categories.findMany());
    const res = await callRoute(productsRoute.POST, {
      key: s.rawKey, method: "POST", path: "/products",
      body: { category_id: cat.id, name_en: "Burger", name_ar: "برجر", base_price: "85.50", sku: "BRG-1" },
    });
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data).toMatchObject({ name_en: "Burger", base_price: "85.50", sku: "BRG-1", is_published: false });

    const events = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.entityId, data.id)));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "catalog.product.created", actorType: "api_key", actorUserId: null });
    expect(events[0].metadata).toMatchObject({ apiKeyId: s.keyId });
  });

  it("refuses another tenant's category (the FK alone would accept it) and unknown fields", async () => {
    const a = await seedStoreWithKey(["products:write"]);
    const b = await seedStoreWithKey(["products:write"]);
    const [foreignCat] = await withTenant(b.tenantId, (tx) => tx.query.categories.findMany());
    const res = await callRoute(productsRoute.POST, {
      key: a.rawKey, method: "POST", path: "/products",
      body: { category_id: foreignCat.id, name_en: "X", name_ar: "س", base_price: 1 },
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error.details.issues[0].path).toBe("category_id");

    const [cat] = await withTenant(a.tenantId, (tx) => tx.query.categories.findMany());
    const extra = await callRoute(productsRoute.POST, {
      key: a.rawKey, method: "POST", path: "/products",
      body: { category_id: cat.id, name_en: "X", name_ar: "س", base_price: "1", tenant_id: b.tenantId },
    });
    expect(extra.status).toBe(422);
    const price = await callRoute(productsRoute.POST, {
      key: a.rawKey, method: "POST", path: "/products",
      body: { category_id: cat.id, name_en: "X", name_ar: "س", base_price: "-1" },
    });
    expect(price.status).toBe(422);
  });

  it("enforces the plan's product quota", async () => {
    const s = await seedApiKey(["products:write"], { plan: "basic" });
    const plan = await getPlanForTenant(s.tenantId);
    const cat = await createCategory(s.tenantId, { nameEn: "C", nameAr: "ج" });
    const limit = plan!.limits.products;
    // Fill the quota directly through the service (fast path for a large limit is not needed: basic is small).
    for (let i = 0; i < limit; i++) await createProduct(s.tenantId, { categoryId: cat.id, nameEn: `p${i}`, nameAr: `p${i}`, basePrice: "1" });
    const res = await callRoute(productsRoute.POST, {
      key: s.rawKey, method: "POST", path: "/products",
      body: { category_id: cat.id, name_en: "over", name_ar: "over", base_price: "1" },
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("quota_exceeded");
  }, 120_000);
});

describe("PATCH /products/{id}", () => {
  it("updates through the service (price-change event) and 404s across tenants", async () => {
    const a = await seedStoreWithKey(["products:write"]);
    const b = await seedStoreWithKey(["products:write"]);
    const res = await callRoute(productRoute.PATCH, {
      key: a.rawKey, method: "PATCH", path: `/products/${a.productId}`, params: { id: a.productId },
      body: { base_price: "120", is_published: false },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ base_price: "120", is_published: false });
    const actions = await withTenant(a.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.entityId, a.productId)));
    expect(actions.filter((e) => e.actorType === "api_key").map((e) => e.action).sort())
      .toEqual(["catalog.product.price_changed", "catalog.product.updated"]);

    const foreign = await callRoute(productRoute.PATCH, {
      key: a.rawKey, method: "PATCH", path: `/products/${b.productId}`, params: { id: b.productId }, body: { name_en: "pwned" },
    });
    expect(foreign.status).toBe(404);
  });

  it("refuses an empty patch", async () => {
    const a = await seedStoreWithKey(["products:write"]);
    const res = await callRoute(productRoute.PATCH, { key: a.rawKey, method: "PATCH", path: `/products/${a.productId}`, params: { id: a.productId }, body: {} });
    expect(res.status).toBe(422);
  });
});

describe("categories", () => {
  it("lists, gets, creates and updates; read scope cannot write", async () => {
    const s = await seedStoreWithKey(["products:read", "products:write"]);
    const created = await callRoute(categoriesRoute.POST, { key: s.rawKey, method: "POST", path: "/categories", body: { name_en: "Drinks", name_ar: "مشروبات" } });
    expect(created.status).toBe(201);
    const { data: cat } = await created.json();
    const patched = await callRoute(categoryRoute.PATCH, { key: s.rawKey, method: "PATCH", path: `/categories/${cat.id}`, params: { id: cat.id }, body: { is_active: false } });
    expect((await patched.json()).data.is_active).toBe(false);
    const got = await callRoute(categoryRoute.GET, { key: s.rawKey, path: `/categories/${cat.id}`, params: { id: cat.id } });
    expect((await got.json()).data.name_en).toBe("Drinks");
    const list = await callRoute(categoriesRoute.GET, { key: s.rawKey, path: "/categories" });
    expect((await list.json()).data.map((c: { name_en: string }) => c.name_en)).toEqual(["Drinks", "Pizza"]);

    const readOnly = await seedStoreWithKey(["products:read"]);
    const denied = await callRoute(categoriesRoute.POST, { key: readOnly.rawKey, method: "POST", path: "/categories", body: { name_en: "x", name_ar: "x" } });
    expect(denied.status).toBe(403);
    const missing = await callRoute(categoryRoute.PATCH, {
      key: s.rawKey, method: "PATCH", path: "/categories/00000000-0000-0000-0000-000000000000",
      params: { id: "00000000-0000-0000-0000-000000000000" }, body: { name_en: "y" },
    });
    expect(missing.status).toBe(404);
  });
});
