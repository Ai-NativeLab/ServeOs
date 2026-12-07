"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { notifyBackInStockNow } from "@/server/stock-alerts/trigger";
import { requireMenuPermission } from "../../menu-permission";
import {
  createProduct,
  updateProduct,
  deleteProduct,
  upsertModifierGroup,
  deleteModifierGroup,
  upsertModifierOption,
  deleteModifierOption,
  setBranchAvailability,
} from "@/server/catalog/service";
import { upsertVariant, deleteVariant, setProductStock } from "@/server/catalog/variants";
import {
  addProductImage, removeProductImage, reorderProductImages, setPrimaryProductImage,
} from "@/server/catalog/images";
import { actionAudit } from "@/server/audit/action-context";
import { DomainError } from "@/shared/errors";
import { archiveProduct, restoreProduct } from "@/server/catalog/archive";

export async function createProductAction(formData: FormData) {
  const ctx = await requireMenuPermission();
  await createProduct(ctx.tenantId, {
    categoryId: String(formData.get("categoryId")),
    nameEn: String(formData.get("nameEn")),
    nameAr: String(formData.get("nameAr")),
    basePrice: String(formData.get("basePrice")),
    descriptionEn: formData.get("descriptionEn") ? String(formData.get("descriptionEn")) : undefined,
    descriptionAr: formData.get("descriptionAr") ? String(formData.get("descriptionAr")) : undefined,
    imageUrl: formData.get("imageUrl") ? String(formData.get("imageUrl")) : undefined,
  }, await actionAudit(ctx));
  revalidatePath("/dashboard/menu");
  redirect("/dashboard/menu");
}

export async function updateProductAction(productId: string, formData: FormData) {
  const ctx = await requireMenuPermission();
  const isPublished = formData.get("isPublished") === "true";
  const isFeatured = formData.get("isFeatured") === "true";
  const hasRetailFields = formData.has("retailFields");
  const trackStock = formData.get("trackStock") === "true";
  await updateProduct(ctx.tenantId, productId, {
    nameEn: String(formData.get("nameEn")),
    nameAr: String(formData.get("nameAr")),
    basePrice: String(formData.get("basePrice")),
    descriptionEn: formData.get("descriptionEn") ? String(formData.get("descriptionEn")) : undefined,
    descriptionAr: formData.get("descriptionAr") ? String(formData.get("descriptionAr")) : undefined,
    // G9: images are managed by the gallery card; the field is only sent by
    // forms that still carry the single-image input.
    ...(formData.has("imageUrl") ? { imageUrl: formData.get("imageUrl") ? String(formData.get("imageUrl")) : null } : {}),
    isPublished,
    isFeatured,
    ...(hasRetailFields
      ? {
          brand: formData.get("brand") ? String(formData.get("brand")) : null,
          sku: formData.get("sku") ? String(formData.get("sku")) : null,
          trackStock,
          stockQuantity: trackStock && formData.get("stockQuantity") !== null && formData.get("stockQuantity") !== ""
            ? Number(formData.get("stockQuantity"))
            : null,
        }
      : {}),
  }, await actionAudit(ctx));
  // Publishing or restocking can satisfy waiting back-in-stock requests.
  after(() => notifyBackInStockNow(ctx.tenantId));
  revalidatePath("/dashboard/menu");
  redirect(`/dashboard/menu/products/${productId}`);
}

/** Permanent delete — only offered on the archive list, and only for a product
 *  that was never sold; the service refuses anything else. */
export async function deleteProductAction(productId: string): Promise<{ error?: string }> {
  const ctx = await requireMenuPermission();
  try {
    await deleteProduct(ctx.tenantId, productId, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
  revalidatePath("/dashboard/menu");
  revalidatePath("/dashboard/menu/archived");
  return {};
}

export async function archiveProductAction(productId: string) {
  const ctx = await requireMenuPermission();
  await archiveProduct(ctx.tenantId, productId, await actionAudit(ctx));
  revalidatePath("/dashboard/menu");
  revalidatePath("/dashboard/menu/archived");
  redirect("/dashboard/menu/archived");
}

export async function restoreProductAction(productId: string): Promise<{ error?: string }> {
  const ctx = await requireMenuPermission();
  try {
    await restoreProduct(ctx.tenantId, productId, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
  revalidatePath("/dashboard/menu");
  revalidatePath("/dashboard/menu/archived");
  return {};
}

export async function upsertModifierGroupAction(productId: string, formData: FormData) {
  const ctx = await requireMenuPermission();
  await upsertModifierGroup(ctx.tenantId, productId, {
    id: formData.get("id") ? String(formData.get("id")) : undefined,
    nameEn: String(formData.get("nameEn")),
    nameAr: String(formData.get("nameAr")),
    required: formData.get("required") === "true",
    minSelections: Number(formData.get("minSelections") ?? 0),
    maxSelections: Number(formData.get("maxSelections") ?? 1),
  }, await actionAudit(ctx));
  revalidatePath(`/dashboard/menu/products/${productId}`);
}

export async function deleteModifierGroupAction(productId: string, groupId: string) {
  const ctx = await requireMenuPermission();
  await deleteModifierGroup(ctx.tenantId, groupId, await actionAudit(ctx));
  revalidatePath(`/dashboard/menu/products/${productId}`);
}

export async function upsertModifierOptionAction(productId: string, groupId: string, formData: FormData) {
  const ctx = await requireMenuPermission();
  await upsertModifierOption(ctx.tenantId, groupId, {
    id: formData.get("id") ? String(formData.get("id")) : undefined,
    nameEn: String(formData.get("nameEn")),
    nameAr: String(formData.get("nameAr")),
    priceDelta: String(formData.get("priceDelta") ?? "0"),
  }, await actionAudit(ctx));
  revalidatePath(`/dashboard/menu/products/${productId}`);
}

export async function deleteModifierOptionAction(productId: string, optionId: string) {
  const ctx = await requireMenuPermission();
  await deleteModifierOption(ctx.tenantId, optionId, await actionAudit(ctx));
  revalidatePath(`/dashboard/menu/products/${productId}`);
}

export async function setBranchAvailabilityAction(
  productId: string,
  branchId: string,
  available: boolean,
  priceOverride?: number,
) {
  const ctx = await requireMenuPermission();
  await setBranchAvailability(ctx.tenantId, branchId, productId, available, priceOverride, await actionAudit(ctx));
  revalidatePath(`/dashboard/menu/products/${productId}`);
}

export async function upsertVariantAction(productId: string, formData: FormData) {
  const ctx = await requireMenuPermission();
  const stockRaw = formData.get("stockQuantity");
  await upsertVariant(ctx.tenantId, productId, {
    id: formData.get("id") ? String(formData.get("id")) : undefined,
    nameEn: String(formData.get("nameEn")),
    nameAr: String(formData.get("nameAr")),
    sku: formData.get("sku") ? String(formData.get("sku")) : null,
    price: String(formData.get("price")),
    stockQuantity: stockRaw !== null && stockRaw !== "" ? Number(stockRaw) : null,
  }, await actionAudit(ctx));
  after(() => notifyBackInStockNow(ctx.tenantId));
  revalidatePath(`/dashboard/menu/products/${productId}`);
}

export async function deleteVariantAction(productId: string, variantId: string) {
  const ctx = await requireMenuPermission();
  await deleteVariant(ctx.tenantId, variantId, await actionAudit(ctx));
  revalidatePath(`/dashboard/menu/products/${productId}`);
}

export async function setProductStockAction(productId: string, formData: FormData) {
  const ctx = await requireMenuPermission();
  const raw = formData.get("stockQuantity");
  await setProductStock(ctx.tenantId, productId, raw !== null && raw !== "" ? Number(raw) : null, await actionAudit(ctx));
  after(() => notifyBackInStockNow(ctx.tenantId));
  revalidatePath("/dashboard/menu");
}

// ── G9: product gallery ──────────────────────────────────────────────────────
// Called from ProductImagesManager (a client component) with plain arguments.
// Each re-checks the permission; the services re-check the product's tenant.

export async function addProductImageAction(productId: string, url: string): Promise<{ error?: string }> {
  const ctx = await requireMenuPermission();
  try {
    await addProductImage(ctx.tenantId, productId, url, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
  revalidatePath(`/dashboard/menu/products/${productId}`);
  return {};
}

export async function removeProductImageAction(productId: string, imageId: string): Promise<void> {
  const ctx = await requireMenuPermission();
  await removeProductImage(ctx.tenantId, productId, imageId, await actionAudit(ctx));
  revalidatePath(`/dashboard/menu/products/${productId}`);
}

export async function reorderProductImagesAction(productId: string, orderedIds: string[]): Promise<void> {
  const ctx = await requireMenuPermission();
  await reorderProductImages(ctx.tenantId, productId, orderedIds, await actionAudit(ctx));
  revalidatePath(`/dashboard/menu/products/${productId}`);
}

export async function setPrimaryProductImageAction(productId: string, imageId: string): Promise<void> {
  const ctx = await requireMenuPermission();
  await setPrimaryProductImage(ctx.tenantId, productId, imageId, await actionAudit(ctx));
  revalidatePath(`/dashboard/menu/products/${productId}`);
}
