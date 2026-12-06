import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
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
  /** What the system holds at the counted location, in the item's base unit. */
  systemQty: number;
  /** null until someone has counted the item. */
  countedQty: number | null;
  varianceQty: number | null;
};
export type CountSheet = { count: StockCount; locationName: string; rows: CountSheetRow[] };

/**
 * One count as the screen shows it: a row per active item at the counted
 * location, whether or not it has been counted yet.
 *
 * `systemQty` for an uncounted item is the live ledger figure for THIS location.
 * An item never stocked here still gets a row, at zero, because finding stock
 * the system does not know about is exactly what a count is for.
 */
export async function getCountSheet(tenantId: string, countId: string): Promise<CountSheet | null> {
  return withTenant(tenantId, async (tx) => {
    const [found] = await tx.select({ count: stockCounts, locationName: storageLocations.name })
      .from(stockCounts)
      .innerJoin(storageLocations, eq(storageLocations.id, stockCounts.locationId))
      .where(eq(stockCounts.id, countId)).limit(1);
    if (!found) return null;

    const lines = await tx.select().from(stockCountLines).where(eq(stockCountLines.countId, countId));
    const lineOf = new Map(lines.map((l) => [l.itemId, l]));
    const open = found.count.status === "open";

    // An open sheet offers every active item. A closed one is a record: only
    // what was counted, including items retired since — and never today's
    // on-hand for the rest, which would read as part of the stocktake.
    const counted = lines.length > 0 ? inArray(inventoryItems.id, lines.map((l) => l.itemId)) : undefined;
    const active = eq(inventoryItems.isActive, true);
    const scope = open ? (counted ? or(active, counted) : active) : counted;
    if (!scope) return { ...found, rows: [] };

    const items = await tx.select({
      itemId: inventoryItems.id, nameEn: inventoryItems.nameEn, baseUom: inventoryItems.baseUom,
    }).from(inventoryItems).where(scope).orderBy(inventoryItems.nameEn);

    const held = open
      ? await tx.select({
          itemId: stockLedger.itemId, onHand: sql<string>`COALESCE(SUM(${stockLedger.qty}), 0)`,
        }).from(stockLedger).where(eq(stockLedger.locationId, found.count.locationId)).groupBy(stockLedger.itemId)
      : [];
    const onHandOf = new Map(held.map((h) => [h.itemId, Number(h.onHand)]));

    return {
      ...found,
      rows: items.map((item) => {
        const line = lineOf.get(item.itemId);
        // A counted line keeps the figure the system held when it was counted,
        // which is what commit measures the variance against.
        return line
          ? { ...item, systemQty: Number(line.systemQty), countedQty: Number(line.countedQty), varianceQty: Number(line.varianceQty) }
          : { ...item, systemQty: onHandOf.get(item.itemId) ?? 0, countedQty: null, varianceQty: null };
      }),
    };
  });
}

export type CountSummary = StockCount & { locationName: string; countedLines: number; varianceLines: number };

/** Counts for the history list: newest first, with where each was taken and what it found. */
export async function listCountSummaries(tenantId: string, f: { limit?: number } = {}): Promise<CountSummary[]> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.select({
      count: stockCounts,
      locationName: storageLocations.name,
      countedLines: sql<number>`COUNT(${stockCountLines.id})::int`,
      varianceLines: sql<number>`(COUNT(*) FILTER (WHERE ${stockCountLines.varianceQty} <> 0))::int`,
    }).from(stockCounts)
      .innerJoin(storageLocations, eq(storageLocations.id, stockCounts.locationId))
      .leftJoin(stockCountLines, eq(stockCountLines.countId, stockCounts.id))
      .groupBy(stockCounts.id, storageLocations.name)
      .orderBy(desc(stockCounts.startedAt))
      .limit(clamp(f.limit));
    return rows.map(({ count, ...rest }) => ({ ...count, ...rest }));
  });
}
