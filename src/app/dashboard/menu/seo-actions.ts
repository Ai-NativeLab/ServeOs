"use server";
import { revalidatePath } from "next/cache";
import { requireMenuPermission } from "../menu-permission";
import { domainErrorValue } from "../action-errors";
import { actionAudit } from "@/server/audit/action-context";
import { setCatalogSlug, setCatalogSeoText } from "@/server/seo/slugs";
import type { CatalogSlugKind } from "@/server/seo/schema";

/** G2: the "Search and sharing" card on a product or category. */
export async function updateCatalogSeoAction(kind: CatalogSlugKind, id: string, formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireMenuPermission();
  try {
    const audit = await actionAudit(ctx);
    const s = (k: string) => String(formData.get(k) ?? "");
    await setCatalogSlug(ctx.tenantId, kind, id, s("slug"), audit);
    await setCatalogSeoText(ctx.tenantId, kind, id, {
      seoTitleEn: s("seoTitleEn"), seoTitleAr: s("seoTitleAr"),
      seoDescriptionEn: s("seoDescriptionEn"), seoDescriptionAr: s("seoDescriptionAr"),
    }, audit);
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(kind === "product" ? `/dashboard/menu/products/${id}` : `/dashboard/menu/categories/${id}`);
}
