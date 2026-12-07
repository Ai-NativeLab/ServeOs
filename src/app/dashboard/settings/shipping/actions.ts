"use server";
import { revalidatePath } from "next/cache";
import { requireFulfillmentPermission } from "../fulfillment-permission";
import { createShippingZone, updateShippingZone, deleteShippingZone } from "@/server/shipping";
import { actionAudit } from "@/server/audit/action-context";
import { domainErrorValue } from "@/app/dashboard/action-errors";
import { parseZoneForm } from "./zone-form";

// Every action re-checks the permission itself; the shipping capability is
// enforced by the service (ShippingNotAvailableError), so a crafted post on a
// restaurant is refused there, not just hidden here.

export async function createZoneAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireFulfillmentPermission();
  try {
    await createShippingZone(ctx.tenantId, parseZoneForm(formData), await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/settings/shipping");
  revalidatePath("/dashboard");
}

export async function updateZoneAction(zoneId: string, formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireFulfillmentPermission();
  try {
    await updateShippingZone(ctx.tenantId, zoneId, parseZoneForm(formData), await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/settings/shipping");
}

export async function setZoneActiveAction(zoneId: string, isActive: boolean): Promise<void | { error: string }> {
  const ctx = await requireFulfillmentPermission();
  try {
    await updateShippingZone(ctx.tenantId, zoneId, { isActive }, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/settings/shipping");
  revalidatePath("/dashboard");
}

export async function deleteZoneAction(zoneId: string): Promise<void | { error: string }> {
  const ctx = await requireFulfillmentPermission();
  try {
    await deleteShippingZone(ctx.tenantId, zoneId, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/settings/shipping");
  revalidatePath("/dashboard");
}
