import { describe, it, expect } from "vitest";
import { count, eq, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { categories, products } from "@/server/catalog/schema";
import { createCategory, createProduct } from "@/server/catalog/service";
import * as productsRoute from "@/app/api/public/v1/products/route";
import { publicApiRoute } from "./handler";
import { apiIdempotencyKeys } from "./schema";
import { callRoute, seedApiKey } from "./test-helpers";

function post(route: (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>, key: string, idem: string) {
  return route(new Request("https://app.serveos.test/api/public/v1/things", {
    method: "POST", headers: { authorization: `Bearer ${key}`, "idempotency-key": idem, "content-type": "application/json" }, body: "{}",
  }), { params: Promise.resolve({}) });
}

const quiet = async <T>(fn: () => Promise<T>) => { const o = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = o; } };

describe("idempotency completes inside the write's transaction (#262 review)", () => {
  it("a failure after the write committed never frees the key: the retry replays, the write does not repeat", async () => {
    const k = await seedApiKey(["products:write"]);
    let committed = 0;
    const route = publicApiRoute({ scope: "products:write", write: true }, async (ctx) => {
      await ctx.withTenant(async (tx) => {
        committed++;
        await ctx.completeIdempotentInTx(tx, { status: 201, body: { data: { n: committed } } });
      });
      throw new Error("failed after the commit");
    });
    const first = await quiet(() => post(route, k.rawKey, "after-commit"));
    expect(first.status).toBe(500);
    const retry = await post(route, k.rawKey, "after-commit");
    expect(retry.status).toBe(201);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await retry.json()).toEqual({ data: { n: 1 } });
    expect(committed).toBe(1);
  });

  it("a write that rolled back takes its completion with it, so the key is free to retry", async () => {
    const k = await seedApiKey(["products:write"]);
    let attempts = 0;
    const route = publicApiRoute({ scope: "products:write", write: true }, async (ctx) => {
      attempts++;
      await ctx.withTenant(async (tx) => {
        await ctx.completeIdempotentInTx(tx, { status: 201, body: { data: {} } });
        if (attempts === 1) throw new Error("rolled back");
      });
      return { status: 201, body: { data: {} } };
    });
    expect((await quiet(() => post(route, k.rawKey, "rolled-back"))).status).toBe(500);
    const retry = await post(route, k.rawKey, "rolled-back");
    expect(retry.status).toBe(201);
    expect(retry.headers.get("idempotent-replayed")).toBeNull();
    expect(attempts).toBe(2);
  });

  it("POST /products stores its replay record in the product's own transaction", async () => {
    const k = await seedApiKey(["products:write"]);
    const cat = await createCategory(k.tenantId, { nameEn: "C", nameAr: "ج" });
    const res = await callRoute(productsRoute.POST, {
      key: k.rawKey, method: "POST", path: "/products", headers: { "idempotency-key": "p-1" },
      body: { category_id: cat.id, name_en: "W", name_ar: "و", base_price: "1.00" },
    });
    expect(res.status).toBe(201);
    const [row] = await withTenant(k.tenantId, (tx) => tx.select().from(apiIdempotencyKeys));
    const [p] = await withTenant(k.tenantId, (tx) => tx.select().from(products));
    expect(row.responseStatus).toBe(201);
    // Same transaction ⇒ same xmin: the replay record was written by the product's own transaction.
    const { rows } = await withTenant(k.tenantId, (tx) => tx.execute<{ same: boolean }>(sql`
      SELECT (SELECT xmin::text FROM api_idempotency_keys WHERE id = ${row.id})
           = (SELECT xmin::text FROM products WHERE id = ${p.id}) AS same`));
    expect(rows[0].same).toBe(true);
  });
});

describe("product quota under concurrent API writes (#262 review)", () => {
  it("counts and inserts under a per-tenant lock: N parallel creates at the limit admit exactly one", async () => {
    const k = await seedApiKey(["products:write"], { plan: "basic" }); // 50 products
    const cat = await createCategory(k.tenantId, { nameEn: "C", nameAr: "ج" });
    await withTenant(k.tenantId, (tx) => tx.insert(products).values(Array.from({ length: 49 }, (_, i) => ({
      tenantId: k.tenantId, categoryId: cat.id, nameEn: `p${i}`, nameAr: `p${i}`, basePrice: "1.00",
    }))));
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => callRoute(productsRoute.POST, {
      key: k.rawKey, method: "POST", path: "/products",
      body: { category_id: cat.id, name_en: `n${i}`, name_ar: `n${i}`, base_price: "1.00" },
    })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 403, 403, 403]);
    // The service itself (dashboard and API share it), racing harder: still exactly the limit.
    const k2 = await seedApiKey(["products:write"], { plan: "basic" });
    const cat2 = await createCategory(k2.tenantId, { nameEn: "C", nameAr: "ج" });
    await withTenant(k2.tenantId, (tx) => tx.insert(products).values(Array.from({ length: 49 }, (_, i) => ({
      tenantId: k2.tenantId, categoryId: cat2.id, nameEn: `p${i}`, nameAr: `p${i}`, basePrice: "1.00",
    }))));
    const raced = await Promise.allSettled(Array.from({ length: 8 }, (_, i) =>
      createProduct(k2.tenantId, { categoryId: cat2.id, nameEn: `r${i}`, nameAr: `r${i}`, basePrice: "1.00" })));
    expect(raced.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const [{ n2 }] = await withTenant(k2.tenantId, (tx) => tx.select({ n2: count() }).from(products));
    expect(Number(n2)).toBe(50);
    const [{ n }] = await withTenant(k.tenantId, (tx) => tx.select({ n: count() }).from(products).where(eq(products.categoryId, cat.id)));
    expect(Number(n)).toBe(50);
    void categories;
  });
});
