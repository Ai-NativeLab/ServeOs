"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { withTenant } from "@/db/with-tenant";
import { isUuid } from "@/lib/uuid";
import { requireInventoryPermission } from "../../inventory-permission";
import { actionAudit } from "@/server/audit/action-context";
import {
  startCount, saveCountEntries, completeCount, readCountEntries, recountCountLines, cancelCount,
  addNewItemsToCount, type CountEntry,
} from "@/server/inventory/service";
import { getCountReview, type CountTotals } from "@/server/inventory/read";
import {
  StockCountConflictError, StockCountInputError, StockCountMovementError, type CountLineState,
} from "@/server/inventory/errors";
import { domainErrorValue } from "../../action-errors";

const COUNTS_PATH = "/dashboard/inventory/counts";

/**
 * What a count action hands back when it refuses. A stale save and unreviewed
 * stock movement both come with the lines as they stand now (`lines`), so the
 * sheet can show the fresh figures instead of only saying something is wrong.
 */
export type CountActionError = { error: string; kind?: "conflict" | "movement"; lines?: CountLineState[] };
export type CountActionResult = void | CountActionError;
export type CountReview = { revision: number; totals: CountTotals };

/**
 * Returned, not thrown: an error class does not survive the server-action
 * boundary, and the fresh lines have to reach the sheet as data.
 */
function countErrorValue(e: unknown): CountActionError {
  if (e instanceof StockCountConflictError) return { error: e.messageFor("en"), kind: "conflict", lines: e.lines };
  if (e instanceof StockCountMovementError) return { error: e.messageFor("en"), kind: "movement", lines: e.lines };
  return domainErrorValue(e);
}

/**
 * Staff hold `inventory:count` without `inventory:manage`: they count shelves,
 * they do not re-cost or reconfigure stock. Every action here re-checks it,
 * because a server action is reachable by a direct POST, not only from the page.
 */
const requireCountPermission = () => requireInventoryPermission("inventory:count");

/** Starts a count on the chosen location — or reopens the one already running there. */
export async function startCountAction(formData: FormData) {
  const ctx = await requireCountPermission();
  let count;
  try {
    count = await withTenant(ctx.tenantId, (tx) => startCount(tx, {
      tenantId: ctx.tenantId,
      locationId: String(formData.get("locationId") ?? ""),
      startedByUserId: ctx.user.id,
    }));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(COUNTS_PATH);
  redirect(`${COUNTS_PATH}/${count.id}`);
}

/** Saves the lines the operator changed. Moves no stock — that happens at completion. */
export async function saveCountAction(countId: string, entries: CountEntry[]): Promise<CountActionResult> {
  const ctx = await requireCountPermission();
  const audit = await actionAudit(ctx);
  try {
    const changed = readCountEntries(entries);
    await withTenant(ctx.tenantId, (tx) => saveCountEntries(tx, ctx.tenantId, countId, changed, audit));
  } catch (e) {
    return countErrorValue(e);
  } finally {
    // Also after a refusal: the sheet must re-render with the figures that won.
    revalidatePath(`${COUNTS_PATH}/${countId}`);
  }
}

/**
 * The step before completing: saves what is still unsaved on the page, then
 * answers what completing the WHOLE count would post — every page of it — and
 * the revision that answer is for. Completion sends the revision back, so the
 * summary someone confirmed is the one that is posted.
 */
export async function reviewCountAction(
  countId: string, entries: CountEntry[],
): Promise<{ review: CountReview } | CountActionError> {
  const ctx = await requireCountPermission();
  const audit = await actionAudit(ctx);
  try {
    const changed = readCountEntries(entries);
    await withTenant(ctx.tenantId, (tx) => saveCountEntries(tx, ctx.tenantId, countId, changed, audit));
    const review = await getCountReview(ctx.tenantId, countId);
    if (!review) throw new StockCountInputError("not_found");
    return { review: { revision: review.revision, totals: review.totals } };
  } catch (e) {
    return countErrorValue(e);
  } finally {
    revalidatePath(`${COUNTS_PATH}/${countId}`);
  }
}

/**
 * Posts every variance to the stock ledger and closes the count, in one
 * transaction. With `expectedRevision` it posts only the count that was
 * reviewed: a line saved by anyone since refuses it.
 */
export async function completeCountAction(
  countId: string, entries: CountEntry[], expectedRevision?: number,
): Promise<CountActionResult> {
  const ctx = await requireCountPermission();
  const audit = await actionAudit(ctx);
  try {
    const changed = readCountEntries(entries);
    if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) throw new StockCountInputError("unreadable_sheet");
    await withTenant(ctx.tenantId, (tx) =>
      completeCount(tx, ctx.tenantId, countId, changed, ctx.user.id, audit, { expectedRevision }));
  } catch (e) {
    return countErrorValue(e);
  } finally {
    revalidatePath(`${COUNTS_PATH}/${countId}`);
  }
  revalidatePath(COUNTS_PATH);
  revalidatePath("/dashboard/inventory");
}

/**
 * Recounts one line: its system figure is retaken now and its counted figure
 * cleared, ready for the shelf to be counted again.
 */
export async function recountLineAction(countId: string, itemId: string, expectedVersion: number): Promise<CountActionResult> {
  const ctx = await requireCountPermission();
  const audit = await actionAudit(ctx);
  try {
    if (!isUuid(itemId) || !Number.isInteger(expectedVersion)) throw new StockCountInputError("unreadable_sheet");
    await withTenant(ctx.tenantId, (tx) =>
      recountCountLines(tx, ctx.tenantId, countId, [{ itemId, expectedVersion }], audit));
  } catch (e) {
    return countErrorValue(e);
  } finally {
    revalidatePath(`${COUNTS_PATH}/${countId}`);
  }
}

/** Puts items created since the count started onto the sheet. */
export async function addNewItemsAction(countId: string): Promise<CountActionResult> {
  const ctx = await requireCountPermission();
  const audit = await actionAudit(ctx);
  try {
    await withTenant(ctx.tenantId, (tx) => addNewItemsToCount(tx, ctx.tenantId, countId, audit));
  } catch (e) {
    return countErrorValue(e);
  }
  revalidatePath(`${COUNTS_PATH}/${countId}`);
}

/** Cancels the count without posting anything, freeing the location for a fresh one. */
export async function cancelCountAction(countId: string): Promise<CountActionResult> {
  const ctx = await requireCountPermission();
  const audit = await actionAudit(ctx);
  try {
    await withTenant(ctx.tenantId, (tx) => cancelCount(tx, ctx.tenantId, countId, ctx.user.id, audit));
  } catch (e) {
    return countErrorValue(e);
  }
  revalidatePath(COUNTS_PATH);
  revalidatePath(`${COUNTS_PATH}/${countId}`);
}
