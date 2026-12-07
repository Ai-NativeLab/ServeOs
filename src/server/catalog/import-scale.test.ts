import { describe, it, expect } from "vitest";
import pg from "pg";
import { listProducts } from "./service";
import { previewCatalogImport, applyCatalogImport, IMPORT_COLUMNS, MAX_IMPORT_ROWS, MAX_IMPORT_STOCK_CHANGES } from "./import-export";
import { seedCatalogTenant } from "./test-fixtures";

/**
 * Review #6: a full-size import (the row cap, every row a product) applies in
 * one short write transaction. Duration and database round trips are logged so
 * they can be quoted; the bounds catch a return to one-statement-per-field
 * writes (the round-trip count is what matters against a remote database,
 * where each one costs a network hop while the store's sales wait).
 */
const HEADER = IMPORT_COLUMNS.join(",");
const file = (rows: number, price: (i: number) => string, stock = (_i: number) => ",") =>
  [HEADER, ...Array.from({ length: rows }, (_, i) => `BIG-${i},Item ${i},صنف ${i},,,Cat ${i % 20},,${price(i)},true,,${stock(i)},,,,,`)].join("\r\n");

/** Times `run` and counts the queries any pg client sends while it runs. */
async function measure<T>(run: () => Promise<T>): Promise<{ result: T; ms: number; queries: number }> {
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const original = proto.query;
  let queries = 0;
  proto.query = function (this: unknown, ...args: unknown[]) {
    queries++;
    return original.apply(this, args);
  };
  const t = performance.now();
  try {
    const result = await run();
    return { result, ms: Math.round(performance.now() - t), queries };
  } finally {
    proto.query = original;
  }
}

const log = (line: string) => process.stderr.write(`[import-scale] ${line}\n`);

describe("catalog import at full size", () => {
  it(`creates then updates ${MAX_IMPORT_ROWS} products, each apply well inside the budget`, async () => {
    const { tenantId, audit } = await seedCatalogTenant({ plan: "enterprise" });
    const create = file(MAX_IMPORT_ROWS, (i) => String(10 + (i % 7)));
    const p1 = await previewCatalogImport(tenantId, create);
    expect(p1.errorCount).toBe(0);
    const c = await measure(() => applyCatalogImport(tenantId, create, p1.catalogVersion, audit));
    expect(c.result.created).toBe(MAX_IMPORT_ROWS);

    const update = file(MAX_IMPORT_ROWS, (i) => String(20 + (i % 7)));
    const p2 = await previewCatalogImport(tenantId, update);
    const u = await measure(() => applyCatalogImport(tenantId, update, p2.catalogVersion, audit));
    expect(u.result.updated).toBe(MAX_IMPORT_ROWS);

    log(`${MAX_IMPORT_ROWS} rows: create apply ${c.ms} ms / ${c.queries} queries, update apply ${u.ms} ms / ${u.queries} queries`);
    expect((await listProducts(tenantId)).filter((p) => p.basePrice.startsWith("2"))).toHaveLength(MAX_IMPORT_ROWS);
    expect(c.ms).toBeLessThan(15_000);
    expect(u.ms).toBeLessThan(15_000);
    // Batched: a handful of statements per 500 rows, not several per row.
    expect(c.queries).toBeLessThan(100);
    expect(u.queries).toBeLessThan(100);
  }, 180_000);

  it(`sets stock on ${MAX_IMPORT_STOCK_CHANGES} of ${MAX_IMPORT_ROWS} rows through the ledger ("update stock" on), and refuses one more`, async () => {
    const { tenantId, audit } = await seedCatalogTenant({ plan: "enterprise", vertical: "retail" });
    const { createBranch } = await import("@/server/branches/service");
    await createBranch(tenantId, { name: "Main" });
    const create = file(MAX_IMPORT_ROWS, () => "10");
    const p1 = await previewCatalogImport(tenantId, create);
    await applyCatalogImport(tenantId, create, p1.catalogVersion, audit);

    const tooMany = file(MAX_IMPORT_ROWS, () => "10", (i) => (i <= MAX_IMPORT_STOCK_CHANGES ? `true,${(i % 9) + 1}` : ","));
    await expect(previewCatalogImport(tenantId, tooMany, { updateStock: true })).rejects.toMatchObject({ reason: "too_many_stock_changes" });

    const stocked = file(MAX_IMPORT_ROWS, (i) => String(11 + (i % 5)), (i) => (i < MAX_IMPORT_STOCK_CHANGES ? `true,${(i % 9) + 1}` : ","));
    const p2 = await previewCatalogImport(tenantId, stocked, { updateStock: true });
    expect(p2.errorCount).toBe(0);
    const s = await measure(() => applyCatalogImport(tenantId, stocked, p2.catalogVersion, audit, { updateStock: true, expectedStock: p2.expectedStock }));
    log(`${MAX_IMPORT_ROWS} rows with ${MAX_IMPORT_STOCK_CHANGES} stock changes: apply ${s.ms} ms / ${s.queries} queries`);
    expect((await listProducts(tenantId)).filter((p) => p.trackStock && (p.stockQuantity ?? 0) > 0)).toHaveLength(MAX_IMPORT_STOCK_CHANGES);
    expect(s.ms).toBeLessThan(15_000);
  }, 300_000);
});
