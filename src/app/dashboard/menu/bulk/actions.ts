"use server";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { notifyBackInStockNow } from "@/server/stock-alerts/trigger";
import { requireMenuPermission } from "../../menu-permission";
import { previewBulkEdit, applyBulkEdit, type BulkChange, type BulkPreview } from "@/server/catalog/bulk";
import { actionAudit } from "@/server/audit/action-context";
import { DomainError } from "@/shared/errors";

/** Narrows what the client sent to a BulkChange; anything else is refused. */
function parseChange(raw: unknown): BulkChange | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  switch (c.field) {
    case "price":
      return (c.mode === "set" || c.mode === "percent" || c.mode === "amount") && typeof c.value === "number"
        ? { field: "price", mode: c.mode, value: c.value } : null;
    case "category":
      return typeof c.categoryId === "string" ? { field: "category", categoryId: c.categoryId } : null;
    case "published":
      return typeof c.value === "boolean" ? { field: "published", value: c.value } : null;
    case "availability":
      return typeof c.branchId === "string" && typeof c.available === "boolean"
        ? { field: "availability", branchId: c.branchId, available: c.available } : null;
    default:
      return null;
  }
}

const ids = (raw: unknown): string[] => (Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);

export async function previewBulkEditAction(productIds: unknown, change: unknown): Promise<{ preview?: BulkPreview; error?: string }> {
  const ctx = await requireMenuPermission();
  const parsed = parseChange(change);
  if (!parsed) return { error: "Choose a change to make" };
  try {
    return { preview: await previewBulkEdit(ctx.tenantId, ids(productIds), parsed) };
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}

export async function applyBulkEditAction(productIds: unknown, change: unknown, previewedVersion: unknown): Promise<{ updated?: number; error?: string }> {
  const ctx = await requireMenuPermission();
  const parsed = parseChange(change);
  if (!parsed || typeof previewedVersion !== "number") return { error: "Preview the change first" };
  try {
    const res = await applyBulkEdit(ctx.tenantId, ids(productIds), parsed, previewedVersion, await actionAudit(ctx));
    after(() => notifyBackInStockNow(ctx.tenantId));
    revalidatePath("/dashboard/menu");
    revalidatePath("/dashboard/menu/bulk");
    return res;
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}
