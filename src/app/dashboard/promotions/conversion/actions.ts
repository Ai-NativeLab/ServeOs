"use server";
import { revalidatePath } from "next/cache";
import { requirePromotionsPermission } from "../../promotions-permission";
import { setBundleComponents, removeBundle } from "@/server/catalog/bundles";
import { setRelatedProducts, updateConversionSettings } from "@/server/conversion";
import { actionAudit } from "@/server/audit/action-context";
import { domainErrorValue } from "../../action-errors";
import { parseBundleForm, parseRelatedForm, parseSettingsForm } from "./form";

const PATH = "/dashboard/promotions/conversion";

export async function setBundleAction(formData: FormData) {
  const ctx = await requirePromotionsPermission();
  const { bundleProductId, components } = parseBundleForm(formData);
  try {
    await setBundleComponents(ctx.tenantId, bundleProductId, components, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(PATH);
}

export async function removeBundleAction(bundleProductId: string) {
  const ctx = await requirePromotionsPermission();
  try {
    await removeBundle(ctx.tenantId, bundleProductId, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(PATH);
}

export async function setRelatedAction(formData: FormData) {
  const ctx = await requirePromotionsPermission();
  const { productId, relatedIds } = parseRelatedForm(formData);
  try {
    await setRelatedProducts(ctx.tenantId, productId, relatedIds, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(PATH);
}

export async function updateConversionSettingsAction(formData: FormData) {
  const ctx = await requirePromotionsPermission();
  try {
    await updateConversionSettings(ctx.tenantId, parseSettingsForm(formData), await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(PATH);
}
