import { and, desc, eq, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { branches } from "@/server/branches/schema";
import { inventoryItems, inventoryLots, storageLocations, stockLedger, stockCounts, stockCountLines } from "./schema";
import type { InventoryItem, InventoryLot, StockCount, StorageLocation } from "./schema";

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
/**
 * Routes build `limit` from `Number(searchParams.get("limit"))`, so a junk query
 * string yields NaN — and NaN survives Math.min/Math.max, reaching the driver as
 * `LIMIT NaN` and turning a bad request into a 500. Anything non-finite falls
 * back to the default instead.
 */
const clamp = (limit?: number): number =>
  Number.isFinite(limit) ? Math.min(Math.max(limit as number, 1), MAX_LIMIT) : DEFAULT_LIMIT;

export type ItemFilters = { kind?: InventoryItem["kind"]; isActive?: boolean; limit?: number };

export async function listItems(tenantId: string, f: ItemFilters = {}): Promise<InventoryItem[]> {
  return withTenant(tenantId, (tx) => {
    const where = [
      f.kind ? eq(inventoryItems.kind, f.kind) : undefined,
      f.isActive !== undefined ? eq(inventoryItems.isActive, f.isActive) : undefined,
    ].filter(Boolean);
    return tx.select().from(inventoryItems)
      .where(where.length ? and(...where) : undefined)
      .orderBy(inventoryItems.nameEn)
      .limit(clamp(f.limit));
  });
}

export async function listLocations(tenantId: string, branchId?: string): Promise<StorageLocation[]> {
  return withTenant(tenantId, (tx) => tx.select().from(storageLocations)
    .where(branchId ? eq(storageLocations.branchId, branchId) : undefined)
    .orderBy(storageLocations.name));
}

export type CountLocation = {
  id: string; name: string; kind: StorageLocation["kind"]; branchId: string; branchName: string;
};

/**
 * The locations a count can be started on, each with its branch. Every branch's
 * default location is called "Kitchen" (or "Front Shelf"), so in a multi-branch
 * tenant the location's own name does not say which one it is — the branch does.
 */
export async function listCountLocations(tenantId: string): Promise<CountLocation[]> {
  return withTenant(tenantId, (tx) => tx.select({
    id: storageLocations.id, name: storageLocations.name, kind: storageLocations.kind,
    branchId: storageLocations.branchId, branchName: branches.name,
  }).from(storageLocations)
    .innerJoin(branches, eq(branches.id, storageLocations.branchId))
    .where(eq(storageLocations.isActive, true))
    .orderBy(branches.name, storageLocations.name, storageLocations.id));
}

export type OnHandRow = {
  itemId: string; nameEn: string; nameAr: string; baseUom: string;
  locationId: string; locationName: string; onHand: number;
};

/**
 * On-hand per (item, location), summed from the LEDGER rather than the lot
 * cache, so this view cannot disagree with the source of truth. Locations with
 * no movements never appear; a location whose stock was oversold appears with a
 * negative figure, which is the signal a manager needs to act on.
 */
export async function getOnHand(
  tenantId: string, f: { itemId?: string; locationId?: string } = {},
): Promise<OnHandRow[]> {
  return withTenant(tenantId, async (tx) => {
    const where = [
      f.itemId ? eq(stockLedger.itemId, f.itemId) : undefined,
      f.locationId ? eq(stockLedger.locationId, f.locationId) : undefined,
    ].filter(Boolean);
    const rows = await tx.select({
      itemId: stockLedger.itemId,
      nameEn: inventoryItems.nameEn,
      nameAr: inventoryItems.nameAr,
      baseUom: inventoryItems.baseUom,
      locationId: stockLedger.locationId,
      locationName: storageLocations.name,
      onHand: sql<string>`COALESCE(SUM(${stockLedger.qty}), 0)`,
    }).from(stockLedger)
      .innerJoin(inventoryItems, eq(inventoryItems.id, stockLedger.itemId))
      .innerJoin(storageLocations, eq(storageLocations.id, stockLedger.locationId))
      .where(where.length ? and(...where) : undefined)
      .groupBy(
        stockLedger.itemId, inventoryItems.nameEn, inventoryItems.nameAr,
        inventoryItems.baseUom, stockLedger.locationId, storageLocations.name,
      )
      .orderBy(inventoryItems.nameEn);
    return rows.map((r) => ({ ...r, onHand: Number(r.onHand) }));
  });
}

/** The remaining lots behind an item's on-hand, in the order FIFO will consume them. */
export async function listLots(
  tenantId: string, f: { itemId?: string; locationId?: string; includeDepleted?: boolean; limit?: number } = {},
): Promise<InventoryLot[]> {
  return withTenant(tenantId, (tx) => {
    const where = [
      f.itemId ? eq(inventoryLots.itemId, f.itemId) : undefined,
      f.locationId ? eq(inventoryLots.locationId, f.locationId) : undefined,
      f.includeDepleted ? undefined : sql`${inventoryLots.qtyRemaining} > 0`,
    ].filter(Boolean);
    return tx.select().from(inventoryLots)
      .where(where.length ? and(...where) : undefined)
      .orderBy(inventoryLots.receivedAt)
      .limit(clamp(f.limit));
  });
}

export async function listCounts(
  tenantId: string, f: { status?: StockCount["status"]; limit?: number } = {},
): Promise<StockCount[]> {
  return withTenant(tenantId, (tx) => tx.select().from(stockCounts)
    .where(f.status ? eq(stockCounts.status, f.status) : undefined)
    .orderBy(desc(stockCounts.startedAt))
    .limit(clamp(f.limit)));
}

export type CountSheetRow = {
  itemId: string; nameEn: string; baseUom: string;
  /**
   * The line's STORED snapshot: what the ledger held at this location when the
   * count started (or when the line was added or last recounted). Never a live
   * figure — this is what the variance is measured and posted against.
   */
  systemQty: number;
  snapshotAt: Date;
  /** null until someone has counted the item. */
  countedQty: number | null;
  varianceQty: number | null;
  /** Sent back with a save, so a line someone else changed meanwhile is not overwritten. */
  version: number;
  /**
   * Net stock movement at the location since the snapshot — sales, receipts,
   * transfers, adjustments. On an open count it is live; on a closed one it is
   * the figure recorded at completion.
   */
  movementQty: number;
  acknowledgedMovementQty: number | null;
  /** Counted, moved since its snapshot, and not acknowledged at that movement: blocks completion. */
  needsReview: boolean;
};

export type CountTotals = {
  lines: number; counted: number; needsReview: number;
  /** Counted lines above / below their system figure. */
  over: number; under: number;
  /** Value of those variances at each item's default unit cost; `underValue` is negative. */
  overValue: number; underValue: number;
  /** Variance lines whose item has no cost, and so are missing from the values. */
  uncostedVarianceLines: number;
  /** Active items created since the count started that are not on it yet. */
  newItems: number;
};

export type CountSheetFilter = "all" | "review" | "uncounted" | "counted";
export type CountSheet = {
  count: StockCount; locationName: string; branchName: string;
  /** `totalRows` is how many lines match the filter and search; `totals` is always the whole count. */
  rows: CountSheetRow[]; page: number; pageSize: number; totalRows: number;
  totals: CountTotals;
};

export const COUNT_SHEET_PAGE_SIZE = 50;
const MOVED = sql`0.0005`;

/** The SQL every count read shares: lines joined to their items and, while open, to live on-hand. */
function countLineSql(count: StockCount) {
  const open = count.status === "open";
  const movement = open
    ? sql`ROUND(COALESCE(live.on_hand, 0) - l.system_qty, 3)`
    : sql`COALESCE(l.movement_qty, 0)`;
  const needsReview = open
    ? sql`(l.counted_qty IS NOT NULL AND ABS(${movement}) >= ${MOVED}
           AND (l.acknowledged_movement_qty IS NULL OR ABS(l.acknowledged_movement_qty - ${movement}) >= ${MOVED}))`
    : sql`FALSE`;
  const from = sql`
    FROM stock_count_lines l
    JOIN inventory_items i ON i.id = l.item_id
    ${open ? sql`LEFT JOIN (
      SELECT item_id, SUM(qty) AS on_hand FROM stock_ledger
       WHERE location_id = ${count.locationId}::uuid GROUP BY item_id
    ) live ON live.item_id = l.item_id` : sql``}
    WHERE l.count_id = ${count.id}::uuid
      ${open ? sql`` : sql`AND l.counted_qty IS NOT NULL`}`;
  return { open, movement, needsReview, from };
}

async function countTotals(tx: Tx, count: StockCount): Promise<CountTotals> {
  const { open, needsReview, from } = countLineSql(count);
  const { rows: [t] } = await tx.execute<{
    lines: number; counted: number; needs_review: number; over: number; under: number;
    over_value: string; under_value: string; uncosted: number;
  }>(sql`
    SELECT COUNT(*)::int AS lines,
           COUNT(l.counted_qty)::int AS counted,
           (COUNT(*) FILTER (WHERE ${needsReview}))::int AS needs_review,
           (COUNT(*) FILTER (WHERE l.variance_qty > 0))::int AS over,
           (COUNT(*) FILTER (WHERE l.variance_qty < 0))::int AS under,
           COALESCE(SUM(l.variance_qty * i.default_unit_cost) FILTER (WHERE l.variance_qty > 0), 0) AS over_value,
           COALESCE(SUM(l.variance_qty * i.default_unit_cost) FILTER (WHERE l.variance_qty < 0), 0) AS under_value,
           (COUNT(*) FILTER (WHERE l.variance_qty <> 0 AND i.default_unit_cost IS NULL))::int AS uncosted
    ${from}`);
  let newItems = 0;
  if (open) {
    const { rows: [n] } = await tx.execute<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM inventory_items i
       WHERE i.is_active
         AND NOT EXISTS (SELECT 1 FROM stock_count_lines x WHERE x.count_id = ${count.id}::uuid AND x.item_id = i.id)`);
    newItems = n.n;
  }
  return {
    lines: t.lines, counted: t.counted, needsReview: t.needs_review, over: t.over, under: t.under,
    overValue: Number(t.over_value), underValue: Number(t.under_value),
    uncostedVarianceLines: t.uncosted, newItems,
  };
}

/**
 * One page of a count as the screen shows it.
 *
 * An open count has a line for every item that was active when it started,
 * counted or not, each showing its STORED system figure and how far stock has
 * moved since. A closed count is a record: only what was counted.
 *
 * Paged because a sheet is one row per item, and a shop's catalogue does not
 * fit in one response; the totals are computed over the whole count, so they
 * do not depend on which page is open.
 */
export async function getCountSheet(
  tenantId: string, countId: string,
  opts: { page?: number; pageSize?: number; filter?: CountSheetFilter; q?: string } = {},
): Promise<CountSheet | null> {
  return withTenant(tenantId, async (tx) => {
    const [found] = await tx.select({
      count: stockCounts, locationName: storageLocations.name, branchName: branches.name,
    }).from(stockCounts)
      .innerJoin(storageLocations, eq(storageLocations.id, stockCounts.locationId))
      .innerJoin(branches, eq(branches.id, stockCounts.branchId))
      .where(eq(stockCounts.id, countId)).limit(1);
    if (!found) return null;

    const { movement, needsReview, from } = countLineSql(found.count);
    const totals = await countTotals(tx, found.count);
    const filter = opts.filter ?? "all";
    const only = {
      all: sql``, review: sql`AND ${needsReview}`,
      uncounted: sql`AND l.counted_qty IS NULL`, counted: sql`AND l.counted_qty IS NOT NULL`,
    }[filter];
    // Search by name or SKU. Paging took away the browser's own find-in-page —
    // an item on page four is not in the document — so the sheet has to offer it.
    // `%`, `_` and `\` are escaped: they are text to find, not wildcards.
    const q = (opts.q ?? "").trim().slice(0, 100);
    const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    const matching = q
      ? sql`AND (i.name_en ILIKE ${pattern} OR i.name_ar ILIKE ${pattern} OR i.sku ILIKE ${pattern})`
      : sql``;

    let totalRows = {
      all: totals.lines, review: totals.needsReview,
      uncounted: totals.lines - totals.counted, counted: totals.counted,
    }[filter];
    if (q) {
      const { rows: [n] } = await tx.execute<{ n: number }>(sql`SELECT COUNT(*)::int AS n ${from} ${only} ${matching}`);
      totalRows = n.n;
    }

    const pageSize = Number.isFinite(opts.pageSize) ? Math.min(Math.max(Math.trunc(opts.pageSize as number), 1), MAX_LIMIT) : COUNT_SHEET_PAGE_SIZE;
    const lastPage = Math.max(1, Math.ceil(totalRows / pageSize));
    const page = Number.isFinite(opts.page) ? Math.min(Math.max(Math.trunc(opts.page as number), 1), lastPage) : 1;

    const { rows } = await tx.execute<{
      item_id: string; name_en: string; base_uom: string; system_qty: string; snapshot_at: Date;
      counted_qty: string | null; variance_qty: string | null; version: number;
      acknowledged_movement_qty: string | null; movement: string; needs_review: boolean;
    }>(sql`
      SELECT l.item_id, i.name_en, i.base_uom, l.system_qty, l.snapshot_at, l.counted_qty, l.variance_qty,
             l.version, l.acknowledged_movement_qty, ${movement} AS movement, ${needsReview} AS needs_review
      ${from} ${only} ${matching}
      ORDER BY i.name_en, i.id
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`);

    const num = (v: string | null) => (v === null ? null : Number(v));
    return {
      ...found, page, pageSize, totalRows, totals,
      rows: rows.map((r) => ({
        itemId: r.item_id, nameEn: r.name_en, baseUom: r.base_uom,
        systemQty: Number(r.system_qty), snapshotAt: new Date(r.snapshot_at),
        countedQty: num(r.counted_qty), varianceQty: num(r.variance_qty), version: r.version,
        movementQty: Number(r.movement), acknowledgedMovementQty: num(r.acknowledged_movement_qty),
        needsReview: r.needs_review,
      })),
    };
  });
}

/** What completing this count would post, and the revision that answer is for. */
export async function getCountReview(
  tenantId: string, countId: string,
): Promise<{ revision: number; status: StockCount["status"]; totals: CountTotals } | null> {
  return withTenant(tenantId, async (tx) => {
    const [count] = await tx.select().from(stockCounts).where(eq(stockCounts.id, countId)).limit(1);
    if (!count) return null;
    return { revision: count.revision, status: count.status, totals: await countTotals(tx, count) };
  });
}

export type CountSummary = StockCount & {
  locationName: string; branchName: string; countedLines: number; varianceLines: number;
};

/** Counts for the history list: newest first, with where each was taken and what it found. */
export async function listCountSummaries(tenantId: string, f: { limit?: number } = {}): Promise<CountSummary[]> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.select({
      count: stockCounts,
      locationName: storageLocations.name,
      branchName: branches.name,
      // An open count carries a snapshot line for every item; only the ones
      // someone has counted are "counted".
      countedLines: sql<number>`COUNT(${stockCountLines.countedQty})::int`,
      varianceLines: sql<number>`(COUNT(*) FILTER (WHERE ${stockCountLines.varianceQty} <> 0))::int`,
    }).from(stockCounts)
      .innerJoin(storageLocations, eq(storageLocations.id, stockCounts.locationId))
      .innerJoin(branches, eq(branches.id, stockCounts.branchId))
      .leftJoin(stockCountLines, eq(stockCountLines.countId, stockCounts.id))
      .groupBy(stockCounts.id, storageLocations.name, branches.name)
      .orderBy(desc(stockCounts.startedAt))
      .limit(clamp(f.limit));
    return rows.map(({ count, ...rest }) => ({ ...count, ...rest }));
  });
}
