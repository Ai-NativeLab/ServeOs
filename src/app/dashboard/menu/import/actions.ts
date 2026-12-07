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

export async function previewImportAction(formData: FormData): Promise<{ preview?: ImportPreview; error?: string }> {
  const ctx = await requireMenuPermission();
  const text = await readFile(formData);
  if (typeof text !== "string") return text;
  try {
    return { preview: await previewCatalogImport(ctx.tenantId, text) };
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
  try {
    const res = await applyCatalogImport(ctx.tenantId, text, version, await actionAudit(ctx));
    after(() => notifyBackInStockNow(ctx.tenantId));
    revalidatePath("/dashboard/menu");
    return res;
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}
