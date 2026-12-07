"use server";
import { revalidatePath } from "next/cache";
import { requireMenuPermission } from "../menu-permission";
import { domainErrorValue } from "../action-errors";
import { actionAudit } from "@/server/audit/action-context";
import { setCatalogSlug } from "@/server/seo/slugs";
import type { CatalogSlugKind } from "@/server/seo/schema";

/** G2: the "Search and sharing" card on a product or category. */
export async function updateCatalogSeoAction(kind: CatalogSlugKind, id: string, formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireMenuPermission();
  try {
    const slug = String(formData.get("slug") ?? "");
    await setCatalogSlug(ctx.tenantId, kind, id, slug, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(kind === "product" ? `/dashboard/menu/products/${id}` : `/dashboard/menu/categories/${id}`);
}
