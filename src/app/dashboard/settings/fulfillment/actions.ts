"use server";
import { revalidatePath } from "next/cache";
import { requireFulfillmentPermission } from "../fulfillment-permission";
import {
  updateBranchOrdering, createDeliveryArea, updateDeliveryArea, deleteDeliveryArea, importDefaultAreas, createGovernorate,
  MAX_AREA_ETA_MINUTES,
} from "@/server/branches/service";
import { DeliveryAreaInputError } from "@/server/branches/errors";
import { describeAreaImport } from "@/server/branches/import-summary";
import { updateTaxSettings } from "@/server/tenancy/settings";
import { actionAudit } from "@/server/audit/action-context";
import type { OpeningHours } from "@/server/branches/schema";

export async function setAcceptingOrdersAction(branchId: string, accepting: boolean) {
  const ctx = await requireFulfillmentPermission();
  await updateBranchOrdering(ctx.tenantId, branchId, { acceptingOrders: accepting }, await actionAudit(ctx));
  revalidatePath("/dashboard/settings/fulfillment");
}

export async function setOpeningHoursAction(branchId: string, formData: FormData) {
  const ctx = await requireFulfillmentPermission();
  const hours: OpeningHours = [];
  for (let day = 0; day < 7; day++) {
    const closed = formData.get(`closed-${day}`) === "on";
    hours.push({ day, closed, open: String(formData.get(`open-${day}`) || "10:00"), close: String(formData.get(`close-${day}`) || "23:00") });
  }
  await updateBranchOrdering(ctx.tenantId, branchId, { openingHours: hours }, await actionAudit(ctx));
  revalidatePath("/dashboard/settings/fulfillment");
}

export async function addAreaAction(branchId: string, formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireFulfillmentPermission();
  try {
    await createDeliveryArea(ctx.tenantId, branchId, {
      nameEn: String(formData.get("nameEn")), nameAr: String(formData.get("nameAr")),
      deliveryFee: String(formData.get("deliveryFee") || "0"), minOrderAmount: String(formData.get("minOrderAmount") || "0"),
      etaMinutes: formData.get("etaMinutes") ? Number(formData.get("etaMinutes")) : null,
      governorateId: formData.get("governorateId") ? String(formData.get("governorateId")) : null,
    }, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof DeliveryAreaInputError) return { error: e.detail };
    throw e;
  }
  revalidatePath("/dashboard/settings/fulfillment");
}

const AMOUNT = /^\d+(\.\d{1,2})?$/;

/** Inline edit of one area (G4, #226): fee, minimum, ETA, governorate, on/off. */
export async function updateAreaAction(areaId: string, formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireFulfillmentPermission();
  const fee = String(formData.get("deliveryFee") || "0").trim();
  const min = String(formData.get("minOrderAmount") || "0").trim();
  if (!AMOUNT.test(fee) || !AMOUNT.test(min)) return { error: "Fee and minimum must be amounts like 25 or 25.50" };
  const eta = formData.get("etaMinutes") ? Number(formData.get("etaMinutes")) : null;
  if (eta !== null && (!Number.isInteger(eta) || eta < 0 || eta > MAX_AREA_ETA_MINUTES)) {
    return { error: `ETA must be a whole number of minutes, at most ${MAX_AREA_ETA_MINUTES}` };
  }
  try {
    await updateDeliveryArea(ctx.tenantId, areaId, {
      deliveryFee: fee, minOrderAmount: min, etaMinutes: eta,
      governorateId: formData.get("governorateId") ? String(formData.get("governorateId")) : null,
      isActive: formData.get("isActive") === "on",
    }, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof DeliveryAreaInputError) return { error: e.detail };
    throw e;
  }
  revalidatePath("/dashboard/settings/fulfillment");
}

/** Imports governorates and their areas from the built-in list into one branch. */
export async function importAreasAction(branchId: string, formData: FormData): Promise<{ error: string } | { message: string }> {
  const ctx = await requireFulfillmentPermission();
  let message: string;
  try {
    const result = await importDefaultAreas(ctx.tenantId, branchId, {
      codes: formData.getAll("codes").map(String),
      deliveryFee: String(formData.get("deliveryFee") ?? ""),
      minOrderAmount: String(formData.get("minOrderAmount") ?? ""),
      etaMinutes: formData.get("etaMinutes") ? Number(formData.get("etaMinutes")) : null,
    }, await actionAudit(ctx));
    message = describeAreaImport(result);
  } catch (e) {
    if (e instanceof DeliveryAreaInputError) return { error: e.detail };
    throw e;
  }
  revalidatePath("/dashboard/settings/fulfillment");
  return { message };
}

export async function createGovernorateAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireFulfillmentPermission();
  try {
    await createGovernorate(ctx.tenantId, {
      nameEn: String(formData.get("nameEn") ?? ""), nameAr: String(formData.get("nameAr") ?? ""),
    }, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof DeliveryAreaInputError) return { error: e.detail };
    throw e;
  }
  revalidatePath("/dashboard/settings/fulfillment");
}

export async function deleteAreaAction(areaId: string) {
  const ctx = await requireFulfillmentPermission();
  await deleteDeliveryArea(ctx.tenantId, areaId, await actionAudit(ctx));
  revalidatePath("/dashboard/settings/fulfillment");
}

export async function setVatAction(formData: FormData) {
  const ctx = await requireFulfillmentPermission();
  await updateTaxSettings(ctx.tenantId, { vatRate: Number(formData.get("vatRate")) }, await actionAudit(ctx));
  revalidatePath("/dashboard/settings/fulfillment");
}
