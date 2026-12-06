import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { notify } from "@/server/notifications/service";
// Schema only — importing catalog's SERVICE here would close a cycle, since
// catalog/variants.ts calls into this module.
import { products, productVariants } from "@/server/catalog/schema";
import {
  inventoryItems, inventoryLots, storageLocations, stockLedger, stockCounts, stockCountLines,
  productInventoryLinks, recipes, recipeComponents,
  type InventoryItem, type StorageLocation, type StockCount,
} from "./schema";
import { qty, roundQty, toBase, withWaste, scaleForYield, assertInventoryUom, type Uom } from "./uom";
import type { UnitOfMeasure } from "@/server/catalog/uom-values";
import { OutOfStockError, InventoryConfigError, StockCountInputError } from "./errors";
import { isUuid } from "@/lib/uuid";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Quantities are stored at scale 3, so anything under half a milli-unit is
 * noise, not a shortfall. The FIFO loop compares its running remainder against
 * this rather than `> 0` so a residue can never spin the loop.
 */
const EPS = 0.0005;

/**
 * The item's UoM columns come from the platform-wide enum, which is a superset
 * including P4's sellable m/m2/bf. Narrowing here means every conversion in this
 * module is on a stockable unit, and a mis-seeded item fails loudly at the first
 * movement rather than writing a nonsense quantity to the ledger.
 */
async function loadItem(tx: Tx, itemId: string): Promise<InventoryItem> {
  const [item] = await tx.select().from(inventoryItems).where(eq(inventoryItems.id, itemId)).limit(1);
  if (!item) throw new InventoryConfigError("inventory item not found");
  return item;
}

function baseUomOf(item: InventoryItem): Uom {
  return assertInventoryUom(item.baseUom);
}

function stockable(item: InventoryItem): { baseUom: Uom; stockToBase: string; purchaseToBase: string; recipeToBase: string } {
  return {
    baseUom: assertInventoryUom(item.baseUom),
    stockToBase: item.stockToBase,
    purchaseToBase: item.purchaseToBase,
    recipeToBase: item.recipeToBase,
  };
}

/**
 * On-hand is a PROJECTION of the ledger — `Σ qty` — never a read of
 * `inventory_lots.qtyRemaining`, which is only a FIFO/expiry cache. When the two
 * disagree the ledger is right and the cache is rebuilt.
 */
export async function onHand(tenantId: string, itemId: string, locationId: string): Promise<number> {
  return withTenant(tenantId, (tx) => onHandOnTx(tx, itemId, locationId));
}

/**
 * The single definition of on-hand for an (item, location). Everything that
 * needs the figure inside a transaction calls this — the count snapshot, the
 * legacy-integer mirror, the catalog reconciler — so the invariant exists once
 * rather than in four copies that can quietly drift apart.
 */
export async function onHandOnTx(tx: Tx, itemId: string, locationId: string): Promise<number> {
  const [row] = await tx.select({ sum: sql<string>`COALESCE(SUM(${stockLedger.qty}), 0)` }).from(stockLedger)
    .where(and(eq(stockLedger.itemId, itemId), eq(stockLedger.locationId, locationId)));
  return roundQty(Number(row?.sum ?? 0));
}

export async function getOrCreateDefaultLocation(
  tx: Tx, tenantId: string, branchId: string, kind: StorageLocation["kind"],
): Promise<StorageLocation> {
  const [existing] = await tx.select().from(storageLocations)
    .where(and(
      eq(storageLocations.branchId, branchId),
      eq(storageLocations.kind, kind),
      eq(storageLocations.isActive, true),
    ))
    .orderBy(sql`is_default DESC`).limit(1);
  if (existing) return existing;
  // Never block a sale on a missing location — provision the branch default lazily.
  // Two concurrent first sales at a branch both reach here, so the insert relies
  // on the partial unique index (one default per branch+kind): the loser conflicts,
  // does nothing, and re-reads the winner's row. Without that, each would create
  // its own shelf and the branch's stock would split across them at random.
  const name = kind === "kitchen" ? "Kitchen" : kind === "retail" ? "Front Shelf" : kind === "back_of_house" ? "Back of House" : "Transit";
  const [created] = await tx.insert(storageLocations)
    .values({ tenantId, branchId, name, kind, isDefault: true })
    .onConflictDoNothing()
    .returning();
  if (created) return created;

  const [winner] = await tx.select().from(storageLocations).where(and(
    eq(storageLocations.branchId, branchId),
    eq(storageLocations.kind, kind),
    eq(storageLocations.isDefault, true),
  )).limit(1);
  if (!winner) throw new InventoryConfigError("could not resolve a default storage location");
  return winner;
}

/**
 * Converts a caller's quantity into the item's base unit.
 *
 * Every writer goes through this. The ledger stores base units only, and
 * `onHand` sums `qty` blind, so a row whose number is not in base units is
 * silently wrong by whatever the factor was — 2 kg recorded as 2 g.
 *
 * `factorKind` uses the item's own declared conversion (a 24-can case, counting
 * in kg while holding in g) instead of the dimensional one; that is what those
 * columns are for.
 */
function toBaseQty(
  item: InventoryItem, value: number, uom: UnitOfMeasure,
  factorKind?: "stock" | "purchase" | "recipe",
): number {
  return toBase(value, assertInventoryUom(uom), stockable(item), factorKind);
}

/**
 * Adds a lot carrying `baseQty`. Every positive movement needs one: on-hand is
 * the ledger, but FIFO can only consume lots, so a credit that skips this
 * produces stock the reports show and no sale can ever reach.
 */
async function creditLot(
  tx: Tx, a: {
    tenantId: string; itemId: string; locationId: string; baseQty: number;
    unitCost?: string | null; lotCode?: string | null; supplierId?: string | null;
    poReceiptLineId?: string | null; receivedAt?: Date; expiryAt?: Date | null;
    lengthMm?: number | null;
  },
): Promise<string> {
  const [lot] = await tx.insert(inventoryLots).values({
    tenantId: a.tenantId, itemId: a.itemId, locationId: a.locationId, lotCode: a.lotCode ?? null,
    qtyReceived: qty(a.baseQty), qtyRemaining: qty(a.baseQty), unitCost: a.unitCost ?? "0",
    supplierId: a.supplierId ?? null, poReceiptLineId: a.poReceiptLineId ?? null,
    receivedAt: a.receivedAt ?? new Date(), expiryAt: a.expiryAt ?? null,
    lengthMm: a.lengthMm != null ? qty(a.lengthMm) : null,
  }).returning({ id: inventoryLots.id });
  return lot.id;
}

export type LotTake = {
  lotId: string; baseQty: number; unitCost: string | null;
  // Lot identity, carried so a consumer that re-creates lots (transfer) can
  // preserve it. Dropping any of these on a move corrupts stock: a lost expiry
  // launders expired goods into sellable ones, a lost length makes a board
  // invisible to every cut sale, a lost receivedAt resets FIFO age.
  lotCode: string | null; expiryAt: Date | null; receivedAt: Date; lengthMm: number | null;
};

/**
 * Consumes `baseQty` FIFO across an item's lots at one location, returning what
 * each lot gave up plus any unmet remainder.
 *
 * The guarded `UPDATE ... WHERE qty_remaining >= take` is the serialization
 * point: under READ COMMITTED a concurrent writer re-evaluates against the newly
 * committed row, so two callers cannot both claim the last unit. A loser simply
 * moves to the next lot.
 *
 * `includeExpired` is false for sales — expired stock must never go out of the
 * door — and true for waste and write-offs, which is precisely how expired stock
 * leaves.
 */
async function debitLots(
  tx: Tx, item: InventoryItem, locationId: string, baseQty: number,
  opts: { includeExpired?: boolean } = {},
): Promise<{ taken: LotTake[]; shortfall: number }> {
  let need = roundQty(baseQty);
  const taken: LotTake[] = [];
  if (need <= EPS) return { taken, shortfall: 0 };

  const order = item.isPerishable
    ? sql`expiry_at ASC NULLS LAST, received_at ASC`
    : sql`received_at ASC`;

  for (let guard = 0; need > EPS && guard < 10_000; guard++) {
    const where = [
      eq(inventoryLots.itemId, item.id),
      eq(inventoryLots.locationId, locationId),
      sql`${inventoryLots.qtyRemaining} > 0`,
      opts.includeExpired ? undefined : sql`(${inventoryLots.expiryAt} IS NULL OR ${inventoryLots.expiryAt} > now())`,
    ].filter(Boolean);

    const [lot] = await tx.select().from(inventoryLots)
      .where(and(...where)).orderBy(order).limit(1);
    if (!lot) break;

    const take = roundQty(Math.min(need, Number(lot.qtyRemaining)));
    if (take <= EPS) break;

    const hit = await tx.update(inventoryLots)
      .set({ qtyRemaining: sql`${inventoryLots.qtyRemaining} - ${qty(take)}` })
      .where(and(eq(inventoryLots.id, lot.id), sql`${inventoryLots.qtyRemaining} >= ${qty(take)}`))
      .returning({ id: inventoryLots.id });
    if (hit.length === 0) continue; // a concurrent writer took it — try the next lot

    taken.push({
      lotId: lot.id, baseQty: take, unitCost: lot.unitCost,
      lotCode: lot.lotCode, expiryAt: lot.expiryAt, receivedAt: lot.receivedAt,
      lengthMm: lot.lengthMm != null ? Number(lot.lengthMm) : null,
    });
    need = roundQty(need - take);
  }
  return { taken, shortfall: need > EPS ? need : 0 };
}

export type ReceiveArgs = {
  tenantId: string; itemId: string; locationId: string; baseQty: number; uom: Uom;
  unitCost?: string | null; lotCode?: string | null; supplierId?: string | null; poReceiptLineId?: string | null;
  expiryAt?: Date | null; receivedAt?: Date; byUserId?: string | null; note?: string | null;
  ledgerType?: "receive" | "adjustment";
  /** Use the item's own conversion (e.g. a 24-can purchase case) instead of the dimensional one. */
  factorKind?: "stock" | "purchase" | "recipe";
  /** P4 cut-to-size: the length of each piece received, so offcuts can be tracked. */
  lengthMm?: number | null;
};

/**
 * Creates a cost-bearing lot and the balancing positive ledger row in one tx.
 * `ledgerType` is `receive` for real deliveries; the backfill passes `adjustment`
 * so an opening balance is never mistaken for a purchase in consumption reports.
 *
 * Emits no audit event of its own: its callers (receiving against a PO, the
 * backfill, an adjustment route) own the operator-facing event, and the ledger
 * row is itself the immutable record of the movement.
 */
export async function receiveStock(tx: Tx, a: ReceiveArgs): Promise<{ lotId: string }> {
  const item = await loadItem(tx, a.itemId);
  // `baseQty` is a misnomer kept for callers: the quantity is interpreted in
  // `uom` and converted, so receiving "2 kg" of a gram-based item books 2000 g.
  // `factorKind: purchase` lets an item declare that its purchase unit is a
  // 24-can case rather than a dimensional conversion.
  const baseQty = toBaseQty(item, a.baseQty, a.uom, a.factorKind);
  const lotId = await creditLot(tx, {
    tenantId: a.tenantId, itemId: a.itemId, locationId: a.locationId, baseQty,
    unitCost: a.unitCost, lotCode: a.lotCode, supplierId: a.supplierId,
    poReceiptLineId: a.poReceiptLineId, receivedAt: a.receivedAt, expiryAt: a.expiryAt,
    lengthMm: a.lengthMm,
  });

  await tx.insert(stockLedger).values({
    tenantId: a.tenantId, itemId: a.itemId, locationId: a.locationId, lotId,
    type: a.ledgerType ?? "receive", qty: qty(baseQty), uom: baseUomOf(item), unitCost: a.unitCost ?? null,
    refType: "inventory_lot", refId: lotId, byUserId: a.byUserId ?? null, note: a.note ?? null,
  });
  await syncLinkedSellable(tx, a.itemId, a.locationId);
  return { lotId };
}

export type AdjustArgs = {
  tenantId: string; itemId: string; locationId: string; baseQty: number; uom: Uom;
  type?: "adjustment" | "waste"; lotId?: string | null; byUserId?: string | null; note?: string | null;
  audit?: AuditActorInput;
};

/**
 * A signed correction, in `uom`, converted to the item's base unit.
 *
 * Waste is an explicit `waste` row, never a silent decrement, so shrinkage stays
 * reportable rather than invisible.
 *
 * The lot cache is maintained either way, which is the point: an INCREASE with
 * no lot would otherwise raise on-hand while creating nothing FIFO can consume,
 * so a shelf could read "10 in stock" and refuse every sale. A DECREASE draws
 * FIFO across lots (including expired ones — writing those off is exactly what
 * waste is for) and records what it could not cover, so the ledger still balances
 * to the on-hand figure a count produced.
 */
export async function adjustStock(tx: Tx, a: AdjustArgs): Promise<void> {
  const item = await loadItem(tx, a.itemId);
  const signed = roundQty(toBaseQty(item, a.baseQty, a.uom));
  const uom = baseUomOf(item);
  const type = a.type ?? "adjustment";

  if (a.lotId) {
    // An explicitly targeted lot: move that cost layer and nothing else. The
    // lot must actually BE this (item, location) — a mistyped id would write
    // one item's ledger row while mutating another item's cache, and the two
    // would disagree forever after.
    const [lot] = await tx.select().from(inventoryLots).where(eq(inventoryLots.id, a.lotId)).limit(1);
    if (!lot || lot.itemId !== a.itemId || lot.locationId !== a.locationId) {
      throw new InventoryConfigError("lot does not belong to this item and location");
    }
    if (signed < 0) {
      // Guarded like every other decrement: the cache must not go negative.
      const hit = await tx.update(inventoryLots)
        .set({ qtyRemaining: sql`${inventoryLots.qtyRemaining} + ${qty(signed)}` })
        .where(and(eq(inventoryLots.id, a.lotId), sql`${inventoryLots.qtyRemaining} >= ${qty(-signed)}`))
        .returning({ id: inventoryLots.id });
      if (hit.length === 0) throw new InventoryConfigError("adjustment exceeds what the lot holds");
    } else {
      await tx.update(inventoryLots)
        .set({ qtyRemaining: sql`${inventoryLots.qtyRemaining} + ${qty(signed)}` })
        .where(eq(inventoryLots.id, a.lotId));
    }
    await tx.insert(stockLedger).values({
      tenantId: a.tenantId, itemId: a.itemId, locationId: a.locationId, lotId: a.lotId,
      type, qty: qty(signed), uom, refType: "adjustment", refId: null,
      byUserId: a.byUserId ?? null, note: a.note ?? null,
    });
  } else if (signed > 0) {
    const lotId = await creditLot(tx, {
      tenantId: a.tenantId, itemId: a.itemId, locationId: a.locationId,
      baseQty: signed, unitCost: item.defaultUnitCost,
    });
    await tx.insert(stockLedger).values({
      tenantId: a.tenantId, itemId: a.itemId, locationId: a.locationId, lotId,
      type, qty: qty(signed), uom, unitCost: item.defaultUnitCost,
      refType: "adjustment", refId: null, byUserId: a.byUserId ?? null, note: a.note ?? null,
    });
  } else if (signed < 0) {
    const { taken, shortfall } = await debitLots(tx, item, a.locationId, -signed, { includeExpired: true });
    for (const t of taken) {
      await tx.insert(stockLedger).values({
        tenantId: a.tenantId, itemId: a.itemId, locationId: a.locationId, lotId: t.lotId,
        type, qty: qty(-t.baseQty), uom, unitCost: t.unitCost,
        refType: "adjustment", refId: null, byUserId: a.byUserId ?? null, note: a.note ?? null,
      });
    }
    if (shortfall > EPS) {
      // More was written off than any lot holds. Recorded against no lot so
      // on-hand still lands where the operator says it should.
      await tx.insert(stockLedger).values({
        tenantId: a.tenantId, itemId: a.itemId, locationId: a.locationId, lotId: null,
        type, qty: qty(-shortfall), uom, refType: "adjustment", refId: null,
        byUserId: a.byUserId ?? null, note: a.note ?? "adjustment beyond available lots",
      });
    }
  }

  await syncLinkedSellable(tx, a.itemId, a.locationId);

  if (a.audit) {
    await recordAuditEvent({ tenantId: a.tenantId, actorUserId: a.audit.actorUserId, fingerprint: a.audit.fingerprint }, {
      action: a.type === "waste" ? "inventory.waste" : "inventory.adjust",
      entityType: "inventory_item", entityId: a.itemId,
      summary: `${a.type === "waste" ? "Wasted" : "Adjusted"} ${qty(signed)} ${a.uom}`,
      metadata: { locationId: a.locationId, baseQty: qty(signed), uom: a.uom, lotId: a.lotId ?? null, note: a.note ?? null },
      actorType: a.audit.actorType,
    }, tx);
  }
}

export type TransferArgs = {
  tenantId: string; itemId: string; fromLocationId: string; toLocationId: string;
  baseQty: number; uom: Uom; byUserId?: string | null; note?: string | null;
  audit?: AuditActorInput;
};

/**
 * Two balanced rows sharing one group id, so a transfer nets to zero across the
 * tenant while moving on-hand between locations. Written as a pair rather than a
 * mutation precisely because the ledger is append-only.
 */
export async function transferStock(tx: Tx, a: TransferArgs): Promise<void> {
  const item = await loadItem(tx, a.itemId);
  const amount = roundQty(toBaseQty(item, a.baseQty, a.uom));
  if (amount <= 0) throw new InventoryConfigError("a transfer quantity must be positive");
  const uom = baseUomOf(item);
  const groupId = randomUUID();

  // Lots move with the stock, not just the ledger. Writing only the two ledger
  // rows would leave the destination with on-hand it has no lot to sell from,
  // while the source kept lots it no longer owns — the same quantity at once
  // unsellable there and still sellable here.
  const { taken, shortfall } = await debitLots(tx, item, a.fromLocationId, amount, { includeExpired: true });
  if (shortfall > EPS) {
    throw new InventoryConfigError("not enough stock at the source location to transfer");
  }

  for (const t of taken) {
    await tx.insert(stockLedger).values({
      tenantId: a.tenantId, itemId: a.itemId, locationId: a.fromLocationId, lotId: t.lotId,
      type: "transfer", qty: qty(-t.baseQty), uom, unitCost: t.unitCost,
      refType: "transfer", refId: groupId, byUserId: a.byUserId ?? null, note: a.note ?? null,
    });
    // A fresh lot at the destination, carrying the source lot's cost AND its
    // identity — expiry, lot code, received date, board length. A move changes
    // where stock sits, nothing about what it is: an expired lot arrives still
    // expired (still unsellable, still awaiting a write-off), a board arrives
    // still cuttable, and FIFO age survives the trip.
    const lotId = await creditLot(tx, {
      tenantId: a.tenantId, itemId: a.itemId, locationId: a.toLocationId,
      baseQty: t.baseQty, unitCost: t.unitCost,
      lotCode: t.lotCode, expiryAt: t.expiryAt, receivedAt: t.receivedAt, lengthMm: t.lengthMm,
    });
    await tx.insert(stockLedger).values({
      tenantId: a.tenantId, itemId: a.itemId, locationId: a.toLocationId, lotId,
      type: "transfer", qty: qty(t.baseQty), uom, unitCost: t.unitCost,
      refType: "transfer", refId: groupId, byUserId: a.byUserId ?? null, note: a.note ?? null,
    });
  }

  await syncLinkedSellable(tx, a.itemId, a.fromLocationId);
  await syncLinkedSellable(tx, a.itemId, a.toLocationId);

  if (a.audit) {
    await recordAuditEvent({ tenantId: a.tenantId, actorUserId: a.audit.actorUserId, fingerprint: a.audit.fingerprint }, {
      action: "inventory.transfer", entityType: "inventory_item", entityId: a.itemId,
      summary: `Transferred ${qty(amount)} ${a.uom} between locations`,
      metadata: { fromLocationId: a.fromLocationId, toLocationId: a.toLocationId, baseQty: qty(amount), uom: a.uom, groupId },
      actorType: a.audit.actorType,
    }, tx);
  }
}

/**
 * Adds counted lines to an OPEN count, snapshotting each item's `systemQty` at
 * the moment that line is entered. Counting a stockroom is not instantaneous —
 * lines arrive in batches as someone walks the shelves — so snapshotting per
 * line measures each variance against what the system believed when that shelf
 * was actually counted.
 *
 * Re-counting an item REPLACES its earlier line rather than appending a second,
 * so a corrected figure is not applied twice at commit.
 */
export async function addCountLines(
  tx: Tx, tenantId: string, countId: string, lines: { itemId: string; countedQty: number }[],
): Promise<void> {
  if (lines.length === 0) return;
  const [count] = await tx.select().from(stockCounts).where(eq(stockCounts.id, countId)).limit(1);
  if (!count) throw new InventoryConfigError("stock count not found");
  if (count.status !== "open") throw new InventoryConfigError(`stock count is already ${count.status}`);

  for (const line of lines) {
    const system = await onHandOnTx(tx, line.itemId, count.locationId);
    const counted = roundQty(line.countedQty);

    await tx.delete(stockCountLines).where(and(
      eq(stockCountLines.countId, countId), eq(stockCountLines.itemId, line.itemId),
    ));
    await tx.insert(stockCountLines).values({
      tenantId, countId, itemId: line.itemId,
      systemQty: qty(system), countedQty: qty(counted), varianceQty: qty(counted - system),
    });
  }
}

/**
 * Reads a count and LOCKS its row for the rest of the transaction.
 *
 * Every mutation of a count — saving lines, recounting, completing, cancelling
 * — starts here, so they run one at a time per count. That is what stops two
 * people completing the same count from both reading "open" and both posting
 * every variance: the second waits here, then reads "committed".
 */
async function lockCount(tx: Tx, countId: string): Promise<StockCount | undefined> {
  const [count] = await tx.select().from(stockCounts).where(eq(stockCounts.id, countId)).limit(1).for("update");
  return count;
}

export type CountEntry = { itemId: string; countedQty: number | null };

/**
 * Narrows what a server action was actually sent into count entries. The
 * action's TypeScript signature is a promise the network does not keep: a
 * hand-built POST can put anything there, and a non-uuid id or a string
 * quantity would otherwise surface as a driver error.
 */
export function readCountEntries(raw: unknown): CountEntry[] {
  const ok = Array.isArray(raw) && raw.every((e) =>
    e !== null && typeof e === "object" && isUuid((e as CountEntry).itemId) &&
    ((e as CountEntry).countedQty === null || typeof (e as CountEntry).countedQty === "number"));
  if (!ok) throw new StockCountInputError("unreadable_sheet");
  return (raw as CountEntry[]).map((e) => ({ itemId: e.itemId, countedQty: e.countedQty }));
}

/**
 * Saves the count sheet as the dashboard posts it: the whole sheet, every time.
 *
 * That is why this is not a plain `addCountLines` call. `addCountLines`
 * re-snapshots `systemQty` for every line it is handed, which is right for a
 * line someone has just counted and wrong for one they counted an hour ago and
 * did not touch: re-measured against a ledger that has since moved, a real
 * shortage reads as "no variance" and never reaches the ledger. So a line whose
 * counted figure has not changed is left exactly as it was.
 */
export async function saveCountEntries(
  tx: Tx, tenantId: string, countId: string, entries: CountEntry[], audit?: AuditActorInput,
): Promise<void> {
  // NaN and Infinity are valid Postgres numerics, so nothing downstream would
  // stop them; a negative count is simply not a count.
  if (entries.some((e) => e.countedQty !== null && !(Number.isFinite(e.countedQty) && e.countedQty >= 0))) {
    throw new StockCountInputError("invalid_quantity");
  }

  // Checked here rather than left to addCountLines/commitCount: those raise
  // InventoryConfigError, whose operator message ("isn't fully configured")
  // would be the wrong thing to toast at someone who double-clicked Complete —
  // and addCountLines skips the check altogether when no line has changed.
  if (!isUuid(countId)) throw new StockCountInputError("not_found");
  const count = await lockCount(tx, countId);
  if (!count) throw new StockCountInputError("not_found");
  if (count.status !== "open") throw new StockCountInputError("not_open");

  // The line's foreign key is satisfied by ANY tenant's item (constraint checks
  // bypass RLS), and a line pointing at one would leave a count that can never
  // be completed. This select is RLS-scoped, so it sees only this tenant's.
  const itemIds = [...new Set(entries.map((e) => e.itemId))];
  if (itemIds.length > 0) {
    const known = await tx.select({ id: inventoryItems.id }).from(inventoryItems).where(inArray(inventoryItems.id, itemIds));
    if (known.length !== itemIds.length) throw new StockCountInputError("unknown_item");
  }

  const saved = await tx.select().from(stockCountLines).where(eq(stockCountLines.countId, countId));
  const savedQty = new Map(saved.map((l) => [l.itemId, Number(l.countedQty)]));

  // A cleared field takes the item back out of the count: it was entered
  // against the wrong row, and leaving the line would adjust stock nobody counted.
  const cleared = entries.filter((e) => e.countedQty === null && savedQty.has(e.itemId)).map((e) => e.itemId);
  if (cleared.length > 0) {
    await tx.delete(stockCountLines).where(and(
      eq(stockCountLines.countId, countId), inArray(stockCountLines.itemId, cleared),
    ));
  }

  const changed = entries.filter((e): e is { itemId: string; countedQty: number } => {
    if (e.countedQty === null) return false;
    const before = savedQty.get(e.itemId);
    return before === undefined || Math.abs(before - roundQty(e.countedQty)) >= EPS;
  });
  await addCountLines(tx, tenantId, countId, changed);

  // No stock has moved yet, but a figure entered and then withdrawn before
  // completion is how a shortage goes missing, so an edit to the sheet is
  // recorded. A save that changed nothing is not an event.
  if (audit && changed.length + cleared.length > 0) {
    await recordAuditEvent({ tenantId, actorUserId: audit.actorUserId, fingerprint: audit.fingerprint }, {
      action: "inventory.count.saved", entityType: "stock_count", entityId: countId,
      summary: `Stock count sheet saved: ${changed.length} recorded, ${cleared.length} cleared`,
      metadata: {
        recorded: changed.length, cleared: cleared.length,
        recordedItemIds: changed.map((e) => e.itemId), clearedItemIds: cleared,
      },
      actorType: audit.actorType,
    }, tx);
  }
}

/**
 * Opens a count against one of the branch's own locations. The membership check
 * matters because a count SNAPSHOTS whatever location it is pointed at: opened
 * against another branch's shelf, its variances would "correct" stock nobody
 * actually counted. A cross-tenant id fails the same way — RLS makes it
 * invisible, so it reads as simply not this branch's.
 */
export async function openCount(
  tx: Tx, a: {
    tenantId: string; branchId: string; locationId: string;
    startedByUserId?: string | null; lines?: { itemId: string; countedQty: number }[];
  },
): Promise<StockCount & { resumed: boolean }> {
  const [loc] = await tx.select().from(storageLocations)
    .where(eq(storageLocations.id, a.locationId)).limit(1);
  if (!loc || loc.branchId !== a.branchId) {
    throw new InventoryConfigError("location does not belong to this branch");
  }
  // The partial unique index (one OPEN count per location) arbitrates two
  // people starting at once: the loser's insert waits for the winner to commit,
  // conflicts, does nothing, and re-reads the winner's count below — the same
  // insert-then-reselect shape getOrCreateDefaultLocation uses.
  const [created] = await tx.insert(stockCounts).values({
    tenantId: a.tenantId, branchId: a.branchId, locationId: a.locationId,
    startedByUserId: a.startedByUserId ?? null,
  }).onConflictDoNothing({ target: stockCounts.locationId, where: sql`status = 'open'` }).returning();

  if (!created) {
    const [open] = await tx.select().from(stockCounts)
      .where(and(eq(stockCounts.locationId, a.locationId), eq(stockCounts.status, "open"))).limit(1);
    if (!open) throw new InventoryConfigError("could not resolve the open count for this location");
    await addCountLines(tx, a.tenantId, open.id, a.lines ?? []);
    return { ...open, resumed: true };
  }
  await addCountLines(tx, a.tenantId, created.id, a.lines ?? []);
  return { ...created, resumed: false };
}

/**
 * Starts a count from the dashboard, which knows only the location: the branch
 * is the location's own, so it cannot be posted wrong.
 *
 * A location with a count already open gets that count back. Two open counts on
 * one shelf would each snapshot it and each post a variance at completion,
 * adjusting the same discrepancy twice.
 */
export async function startCount(
  tx: Tx, a: { tenantId: string; locationId: string; startedByUserId: string | null },
): Promise<StockCount> {
  if (!isUuid(a.locationId)) throw new StockCountInputError("location_not_found");
  // RLS hides another tenant's location, so a foreign id reads as missing.
  const [loc] = await tx.select().from(storageLocations)
    .where(eq(storageLocations.id, a.locationId)).limit(1);
  if (!loc) throw new StockCountInputError("location_not_found");

  // Resuming is openCount's job: it is the one place that settles the race
  // between two people starting a count on the same location.
  return openCount(tx, {
    tenantId: a.tenantId, branchId: loc.branchId, locationId: loc.id, startedByUserId: a.startedByUserId,
  });
}

/**
 * Commits a physical count: one `count` ledger row per line for
 * `countedQty − systemQty`, reconciling the system to what is actually on the
 * shelf. Lines whose variance is zero write nothing — a count that found no
 * discrepancy should not inflate the ledger.
 */
export async function commitCount(
  tx: Tx, tenantId: string, countId: string, byUserId: string | null, audit?: AuditActorInput,
): Promise<void> {
  const count = await lockCount(tx, countId);
  if (!count) throw new InventoryConfigError("stock count not found");
  if (count.status !== "open") throw new InventoryConfigError(`stock count is already ${count.status}`);

  const lines = await tx.select().from(stockCountLines).where(eq(stockCountLines.countId, countId));
  let varianceLines = 0;
  for (const line of lines) {
    const variance = roundQty(Number(line.countedQty) - Number(line.systemQty));
    if (Math.abs(variance) < EPS) continue;
    const item = await loadItem(tx, line.itemId);
    const uom = baseUomOf(item);
    varianceLines += 1;

    // Counted quantities are already in the item's base unit (addCountLines
    // snapshots systemQty from the ledger), so no conversion here — but the lot
    // cache still has to follow, or a surplus would show as on-hand that no sale
    // can reach and a shortage would leave lots holding stock the shelf lacks.
    if (variance > 0) {
      const lotId = await creditLot(tx, {
        tenantId, itemId: line.itemId, locationId: count.locationId,
        baseQty: variance, unitCost: item.defaultUnitCost, lotCode: "COUNT-SURPLUS",
      });
      await tx.insert(stockLedger).values({
        tenantId, itemId: line.itemId, locationId: count.locationId, lotId, type: "count",
        qty: qty(variance), uom, unitCost: item.defaultUnitCost,
        refType: "stock_count", refId: countId, byUserId, note: line.note ?? null,
      });
    } else {
      const { taken, shortfall } = await debitLots(tx, item, count.locationId, -variance, { includeExpired: true });
      for (const t of taken) {
        await tx.insert(stockLedger).values({
          tenantId, itemId: line.itemId, locationId: count.locationId, lotId: t.lotId, type: "count",
          qty: qty(-t.baseQty), uom, unitCost: t.unitCost,
          refType: "stock_count", refId: countId, byUserId, note: line.note ?? null,
        });
      }
      if (shortfall > EPS) {
        await tx.insert(stockLedger).values({
          tenantId, itemId: line.itemId, locationId: count.locationId, lotId: null, type: "count",
          qty: qty(-shortfall), uom, refType: "stock_count", refId: countId, byUserId,
          note: line.note ?? "counted below what the lots held",
        });
      }
    }
  }

  for (const itemId of new Set(lines.map((l) => l.itemId))) {
    await syncLinkedSellable(tx, itemId, count.locationId);
  }

  // Conditional on still being open, as well as the row lock above: if anything
  // ever closes a count without taking that lock, this throws and the postings
  // above roll back with it rather than landing a second time.
  const closed = await tx.update(stockCounts)
    .set({ status: "committed", committedByUserId: byUserId, committedAt: new Date() })
    .where(and(eq(stockCounts.id, countId), eq(stockCounts.status, "open")))
    .returning({ id: stockCounts.id });
  if (closed.length === 0) throw new InventoryConfigError("stock count is no longer open");

  if (audit) {
    await recordAuditEvent({ tenantId, actorUserId: audit.actorUserId, fingerprint: audit.fingerprint }, {
      action: "inventory.count.commit", entityType: "stock_count", entityId: countId,
      summary: `Committed stock count with ${varianceLines} variance line(s)`,
      metadata: { locationId: count.locationId, lines: lines.length, varianceLines },
      actorType: audit.actorType,
    }, tx);
  }
}

/**
 * Completes a count from the dashboard sheet: saves what is on screen, then
 * commits, in the caller's one transaction — so the adjustments posted are for
 * exactly the figures the operator was looking at when they confirmed.
 */
export async function completeCount(
  tx: Tx, tenantId: string, countId: string, entries: CountEntry[],
  byUserId: string | null, audit?: AuditActorInput,
): Promise<void> {
  await saveCountEntries(tx, tenantId, countId, entries, audit);
  // An empty count would close as "committed" having checked nothing, which
  // reads in the history as a clean stocktake that never happened.
  const [line] = await tx.select({ id: stockCountLines.id }).from(stockCountLines)
    .where(eq(stockCountLines.countId, countId)).limit(1);
  if (!line) throw new StockCountInputError("nothing_counted");
  await commitCount(tx, tenantId, countId, byUserId, audit);
}

/**
 * Adopts a sellable that is still tracking stock the legacy way — `trackStock`
 * with a non-null `stockQuantity` and no `product_inventory_links` row — by
 * creating its item, link and opening lot on first sale.
 *
 * This exists because deduction is now gated entirely on a link, while the
 * catalog still writes the legacy integer from four places (createProduct,
 * updateProduct, upsertVariant, setProductStock). The backfill only covered rows
 * that existed when it ran, so anything created afterwards would have sold
 * without limit — the guarded integer UPDATE that used to stop it is gone.
 * Self-healing here covers every writer instead of hooking each one, and it
 * fires once per sellable.
 *
 * Returns null for a genuinely untracked sellable, which must keep selling
 * freely.
 */
async function adoptLegacyTrackedStock(
  tx: Tx, tenantId: string, productId: string, variantId: string | null, locationId: string,
): Promise<string | null> {
  let nameEn: string, nameAr: string, sku: string | null, legacyQty: number | null;

  if (variantId) {
    const [v] = await tx.select().from(productVariants).where(eq(productVariants.id, variantId)).limit(1);
    if (!v || v.stockQuantity === null) return null;
    ({ nameEn, nameAr, sku } = v);
    legacyQty = v.stockQuantity;
  } else {
    const [p] = await tx.select().from(products).where(eq(products.id, productId)).limit(1);
    if (!p || !p.trackStock || p.stockQuantity === null) return null;
    ({ nameEn, nameAr, sku } = p);
    legacyQty = p.stockQuantity;
  }

  const [item] = await tx.insert(inventoryItems).values({
    tenantId, nameEn, nameAr, sku, kind: "finished_good",
    baseUom: "each", stockUom: "each", purchaseUom: "each", recipeUom: "each",
  }).returning({ id: inventoryItems.id });

  // Two tills can hit a product's first sale at once. The partial unique index
  // on (product, variant) makes the link insert the race's arbiter: the loser
  // conflicts, discards its own just-created item, and sells from the winner's
  // — the same insert-then-reselect shape getOrCreateDefaultLocation uses.
  const [link] = await tx.insert(productInventoryLinks).values({
    tenantId, productId, variantId, linkType: "finished_good", itemId: item.id,
  }).onConflictDoNothing().returning({ id: productInventoryLinks.id });

  if (!link) {
    await tx.delete(inventoryItems).where(eq(inventoryItems.id, item.id));
    const [winner] = await tx.select().from(productInventoryLinks).where(and(
      eq(productInventoryLinks.productId, productId),
      variantId ? eq(productInventoryLinks.variantId, variantId) : isNull(productInventoryLinks.variantId),
    )).limit(1);
    if (!winner?.itemId) throw new InventoryConfigError("could not resolve the adopted item for this sellable");
    return winner.itemId;
  }

  if (legacyQty > 0) {
    const lotId = await creditLot(tx, { tenantId, itemId: item.id, locationId, baseQty: legacyQty });
    await tx.insert(stockLedger).values({
      tenantId, itemId: item.id, locationId, lotId, type: "adjustment",
      qty: qty(legacyQty), uom: "each", refType: "inventory_lot", refId: lotId,
      note: "opening balance (adopted on first sale)",
    });
  }
  return item.id;
}

/**
 * Writes on-hand back to the legacy `stockQuantity` integer.
 *
 * The storefront's `inStock` flag still reads that column, and sales no longer
 * touch it, so without this a sold-out product would advertise itself as
 * available forever and every customer would hit an error at checkout instead of
 * a disabled button. Dropped along with the column once `inStock` reads the
 * ledger (spec Migration §5).
 */
/**
 * What can actually be SOLD at a location: on-hand minus anything sitting in an
 * expired lot.
 *
 * On-hand and sellable are deliberately different numbers — expired stock is
 * still held and still counted, it just cannot go out of the door. The storefront
 * needs the sellable figure: mirroring raw on-hand would advertise a shelf of
 * expired goods as available and then fail the customer at checkout, which is the
 * same "advertises then errors" trap as a sold-out product.
 */
export async function sellableOnHand(tx: Tx, itemId: string, locationId: string): Promise<number> {
  const [row] = await tx.select({
    sum: sql<string>`COALESCE(SUM(${inventoryLots.qtyRemaining}), 0)`,
  }).from(inventoryLots).where(and(
    eq(inventoryLots.itemId, itemId),
    eq(inventoryLots.locationId, locationId),
    sql`${inventoryLots.qtyRemaining} > 0`,
    sql`(${inventoryLots.expiryAt} IS NULL OR ${inventoryLots.expiryAt} > now())`,
  ));
  return roundQty(Number(row?.sum ?? 0));
}

/**
 * Re-mirrors every sellable linked to this item at this location.
 *
 * Called from every write path, not just sales: a manager who receives, adjusts,
 * transfers or counts stock through the inventory API moves the ledger, and
 * without this the storefront would keep showing the figure from before —
 * hiding stock that exists, or offering stock that does not.
 */
export async function syncLinkedSellable(tx: Tx, itemId: string, locationId: string): Promise<void> {
  const links = await tx.select().from(productInventoryLinks)
    .where(and(eq(productInventoryLinks.itemId, itemId), eq(productInventoryLinks.linkType, "finished_good")));
  for (const link of links) {
    await mirrorLegacyStock(tx, itemId, locationId, link.productId, link.variantId);
  }
}

async function mirrorLegacyStock(
  tx: Tx, itemId: string, locationId: string, productId: string, variantId: string | null,
): Promise<void> {
  // KNOWN LIMIT: `stockQuantity` is one global integer but this writes ONE
  // location's sellable figure, so for a multi-branch tenant the column holds
  // whichever branch moved stock last. Exact for single-branch tenants (all of
  // them today); accepted for multi-branch because the column is already
  // scheduled to die when `inStock` reads the ledger (spec Migration §5) —
  // that rewire must kill this function rather than inherit it.
  const remaining = Math.max(0, Math.floor(await sellableOnHand(tx, itemId, locationId)));

  if (variantId) {
    await tx.update(productVariants)
      .set({ stockQuantity: remaining })
      .where(and(eq(productVariants.id, variantId), sql`stock_quantity IS NOT NULL`));
  } else {
    await tx.update(products)
      .set({ stockQuantity: remaining })
      .where(and(eq(products.id, productId), eq(products.trackStock, true)));
  }
}

/**
 * Saw kerf — material turned to dust by the blade on every cut. Conservative
 * fixed default rather than per-tenant config: ignoring it entirely would make
 * every offcut a few millimetres longer on paper than on the rack, and that
 * error compounds across a day's cutting until an offcut that "fits" doesn't.
 */
const KERF_MM = 3;

/**
 * Remainder below which an offcut is scrap, not stock. Booking 40 mm ends back
 * onto the rack would fill the system with pieces nobody can sell.
 */
const MIN_OFFCUT_MM = 300;

/**
 * Cut-to-size deduction for stock sold by the metre (P4).
 *
 * A yard does not hold "18 metres of timber" — it holds specific boards, and a
 * 5 m order cannot be filled from six 3 m offcuts. So this consumes whole
 * PIECES: it finds a board long enough, takes one, and books the remainder back
 * as a new lot that is itself sellable.
 *
 * Best fit rather than FIFO on purpose: cutting a short piece from the shortest
 * board that can serve it preserves the long stock, which is the scarce thing.
 * Cutting a 1 m piece from a 6 m board when a 1.2 m offcut is on the rack is how
 * a yard destroys its own inventory.
 */
async function deductCutToSize(
  tx: Tx, a: DeductArgs, item: InventoryItem, locationId: string, cutLengthMm: number,
): Promise<void> {
  const baseUom = baseUomOf(item);
  let retries = 0;

  for (let piece = 0; piece < a.quantity; piece++) {
    const [lot] = await tx.select().from(inventoryLots).where(and(
      eq(inventoryLots.itemId, item.id),
      eq(inventoryLots.locationId, locationId),
      sql`${inventoryLots.qtyRemaining} >= 1`,
      sql`${inventoryLots.lengthMm} IS NOT NULL`,
      sql`${inventoryLots.lengthMm} >= ${cutLengthMm}`,
      sql`(${inventoryLots.expiryAt} IS NULL OR ${inventoryLots.expiryAt} > now())`,
    )).orderBy(sql`length_mm ASC, received_at ASC`).limit(1);

    if (!lot) {
      // No single board is long enough. Total length on hand is irrelevant here,
      // which is exactly why this is not modelled as linear metres.
      if (!a.allowNegative) throw new OutOfStockError(a.productNameEn, a.productNameAr);
      await tx.insert(stockLedger).values({
        tenantId: a.tenantId, itemId: item.id, locationId, lotId: null, type: "sale_deduction",
        qty: qty(-1), uom: baseUom, refType: "order_item", refId: a.orderItemId,
        byUserId: a.byUserId, note: `shortfall — no board ≥ ${cutLengthMm}mm`,
      });
      // Same contract as the FIFO oversell path: the sale completes, a manager
      // hears about it. Committed with the sale's own tx; the outbox sends.
      await notify({ tenantId: a.tenantId }, {
        type: "low_stock",
        severity: "warning",
        title: `${item.nameEn} oversold`,
        body: `A ${cutLengthMm}mm cut of ${item.nameEn} sold with no board long enough — on-hand stays short until a count or delivery reconciles it.`,
        entityType: "inventory_item",
        entityId: item.id,
        targets: [{ role: "owner" }, { role: "manager" }],
        channels: ["in_app", "email"],
        branchId: a.branchId,
      }, tx);
      continue;
    }

    const hit = await tx.update(inventoryLots)
      .set({ qtyRemaining: sql`${inventoryLots.qtyRemaining} - 1` })
      .where(and(eq(inventoryLots.id, lot.id), sql`${inventoryLots.qtyRemaining} >= 1`))
      .returning({ id: inventoryLots.id });
    if (hit.length === 0) {
      // Lost the race — retry this piece, but bounded like debitLots' loop so
      // pathological contention can never spin the transaction forever.
      if (++retries < 10_000) { piece -= 1; continue; }
      throw new InventoryConfigError("could not claim a board after repeated contention");
    }

    await tx.insert(stockLedger).values({
      tenantId: a.tenantId, itemId: item.id, locationId, lotId: lot.id, type: "sale_deduction",
      qty: qty(-1), uom: baseUom, unitCost: lot.unitCost,
      refType: "order_item", refId: a.orderItemId, byUserId: a.byUserId,
      note: `cut ${cutLengthMm}mm from a ${Number(lot.lengthMm)}mm board`,
    });

    const offcut = Number(lot.lengthMm) - cutLengthMm - KERF_MM;
    if (offcut >= MIN_OFFCUT_MM) {
      // `production` is the reserved ledger type for something made rather than
      // bought — an offcut is produced by the cut, so it lands as its own lot at
      // the parent board's cost and can be sold like any other piece.
      const offcutLotId = await creditLot(tx, {
        tenantId: a.tenantId, itemId: item.id, locationId,
        baseQty: 1, unitCost: lot.unitCost, lotCode: lot.lotCode,
        expiryAt: lot.expiryAt, lengthMm: offcut,
      });
      await tx.insert(stockLedger).values({
        tenantId: a.tenantId, itemId: item.id, locationId, lotId: offcutLotId, type: "production",
        qty: qty(1), uom: baseUom, unitCost: lot.unitCost,
        refType: "order_item", refId: a.orderItemId, byUserId: a.byUserId,
        note: `offcut ${offcut}mm returned to stock`,
      });
    }
  }
}

export type DeductArgs = {
  tenantId: string; branchId: string; productId: string; variantId: string | null;
  quantity: number; orderItemId: string; allowNegative: boolean; byUserId: string | null;
  productNameEn: string; productNameAr: string;
  /** P4: set when the sold line is a cut-to-size length, so stock is consumed as boards + offcut. */
  cutLengthMm?: number | null;
};

/**
 * Resolves a sold line to what it actually consumes, then deducts it.
 *
 * No `product_inventory_links` row means no deduction at all — that preserves
 * the behaviour of an untracked sellable under the flat integer counter, and is
 * what lets a restaurant switch `inventory` on before any recipe exists without
 * its menu becoming unsellable.
 *
 * Emits no audit event: this runs inside placeOrder, whose own event records the
 * sale, and the `sale_deduction` ledger rows are the immutable trail of what the
 * sale consumed.
 */
export async function deductForOrderLine(tx: Tx, a: DeductArgs): Promise<void> {
  // Prefer the variant's own link, then fall back to the product's base link.
  // Without the fallback, a product linked at the base level sells its variants
  // without deducting anything at all — silently, and only for variants.
  let link: typeof productInventoryLinks.$inferSelect | undefined;
  if (a.variantId) {
    [link] = await tx.select().from(productInventoryLinks).where(and(
      eq(productInventoryLinks.productId, a.productId),
      eq(productInventoryLinks.variantId, a.variantId),
    )).limit(1);
  }
  if (!link) {
    [link] = await tx.select().from(productInventoryLinks).where(and(
      eq(productInventoryLinks.productId, a.productId),
      isNull(productInventoryLinks.variantId),
    )).limit(1);
  }

  if (!link) {
    // No link yet. Either this sellable is genuinely untracked (sell freely, as
    // the flat counter did for null stock), or it is still on the legacy integer
    // and needs adopting before it can be deducted from.
    const retail = await getOrCreateDefaultLocation(tx, a.tenantId, a.branchId, "retail");
    const adoptedItemId = await adoptLegacyTrackedStock(tx, a.tenantId, a.productId, a.variantId, retail.id);
    if (!adoptedItemId) return;
    const item = await loadItem(tx, adoptedItemId);
    await deductFifo(tx, a, item, retail.id, a.quantity);
    await mirrorLegacyStock(tx, adoptedItemId, retail.id, a.productId, a.variantId);
    return;
  }

  if (link.linkType === "finished_good") {
    if (!link.itemId) throw new InventoryConfigError("finished-goods link has no item");
    const loc = await getOrCreateDefaultLocation(tx, a.tenantId, a.branchId, "retail");
    const item = await loadItem(tx, link.itemId);
    if (a.cutLengthMm && a.cutLengthMm > 0) {
      // Sold by the metre: consume whole boards and book the remainder back.
      await deductCutToSize(tx, a, item, loc.id, a.cutLengthMm);
    } else {
      // A finished good sells in its own base unit, so the integer sold qty IS the base qty.
      await deductFifo(tx, a, item, loc.id, a.quantity);
    }
    // Keep the legacy integer in step so the storefront stops advertising a
    // sold-out item. Scoped to the linked (product, variant) this sale resolved.
    await mirrorLegacyStock(tx, item.id, loc.id, link.productId, link.variantId);
    return;
  }

  if (!link.recipeId) throw new InventoryConfigError("recipe link has no recipe");
  const loc = await getOrCreateDefaultLocation(tx, a.tenantId, a.branchId, "kitchen");
  const [recipe] = await tx.select().from(recipes).where(eq(recipes.id, link.recipeId)).limit(1);
  if (!recipe) throw new InventoryConfigError("linked recipe missing");
  const comps = await tx.select().from(recipeComponents).where(eq(recipeComponents.recipeId, recipe.id));
  for (const c of comps) {
    const [item] = await tx.select().from(inventoryItems).where(eq(inventoryItems.id, c.itemId)).limit(1);
    if (!item) throw new InventoryConfigError("recipe component item missing");
    // `recipe` factorKind lets an item declare how its recipe unit converts —
    // e.g. counted in kg but consumed in g — instead of only the dimensional route.
    const perBatch = withWaste(
      toBaseQty(item, Number(c.qty), c.uom, c.uom === item.recipeUom ? "recipe" : undefined),
      Number(c.wastePct),
    );
    const need = scaleForYield(perBatch, a.quantity, Number(recipe.yieldQty));
    await deductFifo(tx, a, item, loc.id, need);
  }
}

/**
 * FIFO across an item's lots at one location.
 *
 * The guarded `UPDATE ... WHERE qty_remaining >= take` is the serialization
 * point, exactly as `stockQuantity >= quantity` was on the flat counter: under
 * READ COMMITTED the second concurrent writer re-evaluates its WHERE against the
 * newly committed row, so two sales cannot both claim the last unit of a lot. A
 * loser simply re-reads and continues to the next candidate lot.
 */
async function deductFifo(
  tx: Tx, a: DeductArgs, item: InventoryItem, locationId: string, needBase: number,
): Promise<void> {
  const baseUom = baseUomOf(item);
  if (roundQty(needBase) <= EPS) return;

  // Sales never touch expired lots — expired stock must not go out of the door.
  const { taken, shortfall: need } = await debitLots(tx, item, locationId, needBase);
  for (const t of taken) {
    await tx.insert(stockLedger).values({
      tenantId: a.tenantId, itemId: item.id, locationId, lotId: t.lotId, type: "sale_deduction",
      qty: qty(-t.baseQty), uom: baseUom, unitCost: t.unitCost,
      refType: "order_item", refId: a.orderItemId, byUserId: a.byUserId,
    });
  }

  if (need > EPS) {
    // Retail cannot sell a can it does not have; the order rolls back whole.
    if (!a.allowNegative) throw new OutOfStockError(a.productNameEn, a.productNameAr);

    // Kitchen policy: the dish is already made and the customer is at the till,
    // so record the shortfall against no lot, let on-hand go negative, and tell
    // a manager. Failing the sale here would be the wrong trade.
    await tx.insert(stockLedger).values({
      tenantId: a.tenantId, itemId: item.id, locationId, lotId: null, type: "sale_deduction",
      qty: qty(-need), uom: baseUom, refType: "order_item", refId: a.orderItemId,
      byUserId: a.byUserId, note: "shortfall — allowNegativeStock",
    });

    // Runs on OUR tx, so the alert commits with the sale or not at all, and it
    // never touches the network — the outbox worker sends.
    await notify({ tenantId: a.tenantId }, {
      type: "low_stock",
      severity: "warning",
      title: `${item.nameEn} oversold`,
      body: `${item.nameEn} went ${qty(need)} ${baseUom} below zero — on-hand stays negative until a count or delivery reconciles it.`,
      entityType: "inventory_item",
      entityId: item.id,
      targets: [{ role: "owner" }, { role: "manager" }],
      channels: ["in_app", "email"],
      branchId: a.branchId,
    }, tx);
  }
}

export type ReverseArgs = {
  tenantId: string; orderId: string; orderItemIds?: string[]; byUserId?: string | null;
};

/**
 * Reverses a sale's deductions by appending `refund_restock` rows — never by
 * editing the originals, which the append-only trigger forbids anyway.
 *
 * Each reversal restores the SAME lot it came from, so FIFO cost layers stay
 * honest instead of a returned item silently re-entering stock at the wrong
 * cost. A shortfall row (lotId null) is reversed as another lot-less row.
 */
export async function reverseOrderDeductions(tx: Tx, a: ReverseArgs): Promise<void> {
  // `sale_deduction` rows are what the sale took; `production` rows are what the
  // sale MADE (a cut's offcut lot). A cancel reverses both, or a cut order comes
  // back as the full board AND its offcut — a phantom piece per cut.
  const rows = await tx.select().from(stockLedger).where(and(
    inArray(stockLedger.type, ["sale_deduction", "production"]),
    eq(stockLedger.refType, "order_item"),
    // Refunds (Spec 3) reverse named lines; a cancel reverses the whole order.
    a.orderItemIds?.length
      ? inArray(stockLedger.refId, a.orderItemIds)
      : sql`${stockLedger.refId} IN (SELECT id::text FROM order_items WHERE order_id = ${a.orderId})`,
  ));

  for (const row of rows) {
    // Already reversed? Then this is a re-entrant cancel and must not double-restock.
    const [existing] = await tx.select({ id: stockLedger.id }).from(stockLedger).where(and(
      eq(stockLedger.type, "refund_restock"),
      eq(stockLedger.refType, "stock_ledger"),
      eq(stockLedger.refId, row.id),
    )).limit(1);
    if (existing) continue;

    // A deduction reverses positive (stock comes back); a production reverses
    // negative (the offcut is un-made). Both land as `refund_restock` rows
    // paired to their original, so the idempotency check above covers them all.
    const amount = roundQty(-Number(row.qty));
    if (Math.abs(amount) <= EPS) continue;

    if (row.type === "production") {
      // Cancel models cancel-before-cut: the saw never ran, so the offcut never
      // existed. The guarded UPDATE proves it is still on the rack; if it has
      // already been sold, the cut demonstrably DID happen — the offcut stays
      // sold, the reversal is skipped, and a stock count reconciles the length
      // drift, because un-producing sold stock would drive the lot negative.
      if (row.lotId) {
        const hit = await tx.update(inventoryLots)
          .set({ qtyRemaining: sql`${inventoryLots.qtyRemaining} - ${qty(-amount)}` })
          .where(and(eq(inventoryLots.id, row.lotId), sql`${inventoryLots.qtyRemaining} >= ${qty(-amount)}`))
          .returning({ id: inventoryLots.id });
        if (hit.length === 0) continue;
      }
      await tx.insert(stockLedger).values({
        tenantId: a.tenantId, itemId: row.itemId, locationId: row.locationId, lotId: row.lotId,
        type: "refund_restock", qty: qty(amount), uom: row.uom, unitCost: row.unitCost,
        refType: "stock_ledger", refId: row.id, byUserId: a.byUserId ?? null,
        note: "offcut removed — cut order cancelled",
      });
      continue;
    }

    // Always restore to the ORIGINAL lot, including one since drained to zero —
    // that is exactly the right cost layer for goods that came out of it.
    //
    // The spec asks for a "depleted/expired lot lands on a review lot" fallback
    // so a consumed cost layer is not resurrected. Neither half needs a second
    // lot here, and both reasons are structural rather than convenient:
    //   - A lot can never be MISSING. stock_ledger.lot_id references
    //     inventory_lots ON DELETE RESTRICT, so a lot with ledger rows cannot be
    //     deleted; a fallback for it would be unreachable code.
    //   - An EXPIRED lot is already excluded from deductFifo, so restoring to it
    //     puts the quantity back on hand — visible, and awaiting an explicit
    //     waste row — without it ever being resold as fresh. That IS the review
    //     outcome the spec wanted, reached through the expiry rule.
    await tx.insert(stockLedger).values({
      tenantId: a.tenantId, itemId: row.itemId, locationId: row.locationId, lotId: row.lotId,
      type: "refund_restock", qty: qty(amount), uom: row.uom, unitCost: row.unitCost,
      refType: "stock_ledger", refId: row.id, byUserId: a.byUserId ?? null,
    });

    if (row.lotId) {
      await tx.update(inventoryLots)
        .set({ qtyRemaining: sql`${inventoryLots.qtyRemaining} + ${qty(amount)}` })
        .where(eq(inventoryLots.id, row.lotId));
    }
  }

  // The storefront flag has to follow the restored stock. The sale that drove
  // the mirror to zero synced it on the way down; without the matching sync
  // here, a cancelled sell-out leaves `stockQuantity` at 0 and the product
  // advertising itself as sold out while the shelf holds it again.
  const touched = new Map<string, { itemId: string; locationId: string }>();
  for (const row of rows) {
    touched.set(`${row.itemId}:${row.locationId}`, { itemId: row.itemId, locationId: row.locationId });
  }
  for (const t of touched.values()) {
    await syncLinkedSellable(tx, t.itemId, t.locationId);
  }
}
