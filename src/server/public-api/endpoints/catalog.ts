import { and, eq, getTableColumns } from "drizzle-orm";
import { z } from "zod";
import { categories, products, type Category, type Product } from "@/server/catalog/schema";
import { createCategory, createProduct, getProduct, updateCategory, updateProduct } from "@/server/catalog/service";
import type { Tx } from "@/db/with-tenant";
import type { PublicApiHandler } from "../handler";
import { PublicApiError, notFound } from "../errors";
import { serializeCategory, serializeProduct } from "../serializers";
import { allOf, decodeCursor, keyset, page, parseLimit, pathId, tsText, uuidParam } from "../params";

// ── input schemas (strict: an unknown field is a 422, not a silent no-op) ────

const money = z.union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d{1,10}(\.\d{1,2})?$/.test(v), "a non-negative amount with at most 2 decimals");
const name = z.string().trim().min(1).max(200);
const optText = z.string().trim().max(2000).nullable().optional();
const imageUrl = z.string().url().max(2000).refine((u) => u.startsWith("https://"), "must be an https URL").nullable().optional();

const productCreate = z.object({
  category_id: z.string().uuid(),
  name_en: name,
  name_ar: name,
  base_price: money,
  description_en: optText,
  description_ar: optText,
  image_url: imageUrl,
  sort_order: z.number().int().min(0).max(1_000_000).optional(),
  is_featured: z.boolean().optional(),
  brand: z.string().trim().max(200).nullable().optional(),
  sku: z.string().trim().max(200).nullable().optional(),
  track_stock: z.boolean().optional(),
  stock_quantity: z.number().int().min(0).nullable().optional(),
}).strict();

const productUpdate = productCreate.partial().extend({ is_published: z.boolean().optional() }).strict()
  .refine((o) => Object.keys(o).length > 0, "at least one field");

const categoryCreate = z.object({
  name_en: name,
  name_ar: name,
  description_en: optText,
  description_ar: optText,
  image_url: imageUrl,
  sort_order: z.number().int().min(0).max(1_000_000).optional(),
}).strict();

const categoryUpdate = categoryCreate.partial().extend({ is_active: z.boolean().optional() }).strict()
  .refine((o) => Object.keys(o).length > 0, "at least one field");

/** snake_case wire fields → the service's camelCase input, dropping absent keys. */
function toServiceInput(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    out[k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] = v;
  }
  return out;
}

/**
 * The FK alone would accept ANOTHER tenant's category id — referential checks
 * bypass RLS — so the category is looked up inside this tenant first.
 */
async function assertCategoryInTenant(tx: Tx, tenantId: string, categoryId: string): Promise<void> {
  const [row] = await tx.select({ id: categories.id }).from(categories)
    .where(and(eq(categories.id, categoryId), eq(categories.tenantId, tenantId))).limit(1);
  if (!row) {
    throw new PublicApiError(422, "validation_failed", "The request body is invalid.", {
      issues: [{ path: "category_id", message: "No such category" }],
    });
  }
}

// ── products ────────────────────────────────────────────────────────────────

export const listProductsHandler: PublicApiHandler<Record<string, string>> = async (ctx, { url }) => {
  const limit = parseLimit(url);
  const categoryId = uuidParam(url, "category_id");
  const ks = keyset(products.createdAt, products.id, decodeCursor(url));
  const rows = await ctx.withTenant((tx) =>
    tx.select({ ...getTableColumns(products), _ts: tsText(products.createdAt) }).from(products)
      .where(allOf(eq(products.tenantId, ctx.tenantId), categoryId ? eq(products.categoryId, categoryId) : undefined, ks.where))
      .orderBy(...ks.orderBy)
      .limit(limit + 1),
  );
  return { body: page(rows, limit, (r) => serializeProduct(r)) };
};

export const getProductHandler: PublicApiHandler<{ id: string }> = async (ctx, { params }) => {
  const id = pathId(params.id, "Product");
  const product = await getProduct(ctx.tenantId, id); // ProductNotFoundError → 404
  return { body: { data: serializeProduct(product, product.modifierGroups) } };
};

export const createProductHandler: PublicApiHandler<Record<string, string>> = async (ctx, { body }) => {
  const input = productCreate.parse(body);
  await ctx.withTenant((tx) => assertCategoryInTenant(tx, ctx.tenantId, input.category_id));
  // The dashboard's own service: plan quota, audit (key as actor), catalog version bump.
  const respond = (p: Product) => ({ status: 201, body: { data: serializeProduct(p) } });
  const created = await createProduct(ctx.tenantId, toServiceInput(input) as Parameters<typeof createProduct>[1], ctx.audit, {
    inTx: (tx, row) => ctx.completeIdempotentInTx(tx, respond(row)),
  });
  return respond(created);
};

export const updateProductHandler: PublicApiHandler<{ id: string }> = async (ctx, { params, body }) => {
  const id = pathId(params.id, "Product");
  const input = productUpdate.parse(body);
  if (input.category_id) {
    const categoryId = input.category_id;
    await ctx.withTenant((tx) => assertCategoryInTenant(tx, ctx.tenantId, categoryId));
  }
  const respond = (p: Product) => ({ body: { data: serializeProduct(p) } });
  const updated = await updateProduct(ctx.tenantId, id, toServiceInput(input), ctx.audit, {
    inTx: (tx, row) => ctx.completeIdempotentInTx(tx, respond(row)),
  });
  return respond(updated);
};

// ── categories ──────────────────────────────────────────────────────────────

export const listCategoriesHandler: PublicApiHandler<Record<string, string>> = async (ctx, { url }) => {
  const limit = parseLimit(url);
  const ks = keyset(categories.createdAt, categories.id, decodeCursor(url));
  const rows = await ctx.withTenant((tx) =>
    tx.select({ ...getTableColumns(categories), _ts: tsText(categories.createdAt) }).from(categories)
      .where(allOf(eq(categories.tenantId, ctx.tenantId), ks.where))
      .orderBy(...ks.orderBy)
      .limit(limit + 1),
  );
  return { body: page(rows, limit, (r) => serializeCategory(r)) };
};

async function loadCategory(ctx: Parameters<PublicApiHandler<unknown>>[0], id: string) {
  const [row] = await ctx.withTenant((tx) =>
    tx.select().from(categories).where(and(eq(categories.id, id), eq(categories.tenantId, ctx.tenantId))).limit(1),
  );
  if (!row) throw notFound("Category");
  return row;
}

export const getCategoryHandler: PublicApiHandler<{ id: string }> = async (ctx, { params }) => {
  const row = await loadCategory(ctx, pathId(params.id, "Category"));
  return { body: { data: serializeCategory(row) } };
};

export const createCategoryHandler: PublicApiHandler<Record<string, string>> = async (ctx, { body }) => {
  const input = categoryCreate.parse(body);
  const respond = (c: Category) => ({ status: 201, body: { data: serializeCategory(c) } });
  const created = await createCategory(ctx.tenantId, toServiceInput(input) as Parameters<typeof createCategory>[1], ctx.audit, {
    inTx: (tx, row) => ctx.completeIdempotentInTx(tx, respond(row)),
  });
  return respond(created);
};

export const updateCategoryHandler: PublicApiHandler<{ id: string }> = async (ctx, { params, body }) => {
  const id = pathId(params.id, "Category");
  const input = categoryUpdate.parse(body);
  await loadCategory(ctx, id); // updateCategory throws a plain Error on a miss; answer 404 first
  const respond = (c: Category) => ({ body: { data: serializeCategory(c) } });
  const updated = await updateCategory(ctx.tenantId, id, toServiceInput(input), ctx.audit, {
    inTx: (tx, row) => ctx.completeIdempotentInTx(tx, respond(row)),
  });
  return respond(updated);
};
