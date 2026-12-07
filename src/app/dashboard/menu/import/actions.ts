"use server";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { notifyBackInStockNow } from "@/server/stock-alerts/trigger";
import { requireMenuPermission } from "../../menu-permission";
import {
  previewCatalogImport, applyCatalogImport, MAX_IMPORT_BYTES, type ImportPreview,
} from "@/server/catalog/import-export";
import { actionAudit } from "@/server/audit/action-context";
import { DomainError } from "@/shared/errors";

async function readFile(formData: FormData): Promise<string | { error: string }> {
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: "Choose a CSV file" };
  if (file.size > MAX_IMPORT_BYTES) return { error: `The file is larger than ${MAX_IMPORT_BYTES / 1024} KB` };
  return file.text();
}

/** The "update stock" tick — off unless the form says otherwise. */
const updateStockOf = (formData: FormData) => formData.get("updateStock") === "on";

/** The current stock figures the preview showed, sent back so the apply can refuse if any moved. */
function expectedStockOf(formData: FormData): Record<string, number | null> | null {
  const raw = formData.get("expectedStock");
  if (typeof raw !== "string" || raw === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, number | null> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v !== null && !(typeof v === "number" && Number.isInteger(v))) return null;
      out[k] = v;
    }
    return out;
  } catch {
    return null;
  }
}

export async function previewImportAction(formData: FormData): Promise<{ preview?: ImportPreview; error?: string }> {
  const ctx = await requireMenuPermission();
  const text = await readFile(formData);
  if (typeof text !== "string") return text;
  try {
    return { preview: await previewCatalogImport(ctx.tenantId, text, { updateStock: updateStockOf(formData) }) };
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}

export async function applyImportAction(formData: FormData): Promise<{ created?: number; updated?: number; error?: string }> {
  const ctx = await requireMenuPermission();
  const text = await readFile(formData);
  if (typeof text !== "string") return text;
  const version = Number(formData.get("catalogVersion"));
  if (!Number.isInteger(version)) return { error: "Preview the file first" };
  const expectedStock = expectedStockOf(formData);
  if (expectedStock === null) return { error: "Preview the file first" };
  try {
    const res = await applyCatalogImport(ctx.tenantId, text, version, await actionAudit(ctx), {
      updateStock: updateStockOf(formData), expectedStock,
    });
    after(() => notifyBackInStockNow(ctx.tenantId));
    revalidatePath("/dashboard/menu");
    return res;
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}
