"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { withTenant } from "@/db/with-tenant";
import { requireInventoryPermission } from "../../inventory-permission";
import { actionAudit } from "@/server/audit/action-context";
import { startCount, saveCountEntries, completeCount, readCountEntries, type CountEntry } from "@/server/inventory/service";
import { domainErrorValue } from "../../action-errors";

const COUNTS_PATH = "/dashboard/inventory/counts";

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

/** Saves the sheet as it stands. Moves no stock — that happens at completion. */
export async function saveCountAction(countId: string, entries: CountEntry[]) {
  const ctx = await requireCountPermission();
  const audit = await actionAudit(ctx);
  try {
    const sheet = readCountEntries(entries);
    await withTenant(ctx.tenantId, (tx) => saveCountEntries(tx, ctx.tenantId, countId, sheet, audit));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(`${COUNTS_PATH}/${countId}`);
}

/** Saves the sheet and posts every variance to the stock ledger, in one transaction. */
export async function completeCountAction(countId: string, entries: CountEntry[]) {
  const ctx = await requireCountPermission();
  const audit = await actionAudit(ctx);
  try {
    const sheet = readCountEntries(entries);
    await withTenant(ctx.tenantId, (tx) => completeCount(tx, ctx.tenantId, countId, sheet, ctx.user.id, audit));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(COUNTS_PATH);
  revalidatePath(`${COUNTS_PATH}/${countId}`);
  revalidatePath("/dashboard/inventory");
}
