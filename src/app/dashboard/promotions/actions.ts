"use server";
import { revalidatePath } from "next/cache";
import { requirePromotionsPermission } from "../promotions-permission";
import { createPromotion, updatePromotion, setPromotionStatus, deletePromotion } from "@/server/promotions";
import { actionAudit } from "@/server/audit/action-context";
import { domainErrorValue } from "../action-errors";
import { parsePromotionForm } from "./form";

export async function createPromotionAction(formData: FormData) {
  const ctx = await requirePromotionsPermission();
  try {
    await createPromotion(ctx.tenantId, parsePromotionForm(formData, ctx.tenant.timezone), await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/promotions");
}

export async function updatePromotionAction(id: string, formData: FormData) {
  const ctx = await requirePromotionsPermission();
  try {
    await updatePromotion(ctx.tenantId, id, parsePromotionForm(formData, ctx.tenant.timezone), await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/promotions");
  revalidatePath(`/dashboard/promotions/${id}`);
}

export async function setPromotionStatusAction(id: string, status: "active" | "paused") {
  const ctx = await requirePromotionsPermission();
  try {
    await setPromotionStatus(ctx.tenantId, id, status, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/promotions");
}

export async function deletePromotionAction(id: string) {
  const ctx = await requirePromotionsPermission();
  try {
    await deletePromotion(ctx.tenantId, id, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/promotions");
}
