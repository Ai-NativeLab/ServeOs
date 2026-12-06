"use server";
import { revalidatePath } from "next/cache";
import { requireFulfillmentPermission } from "../fulfillment-permission";
import { setOrderEmailAlerts } from "@/server/tenancy/settings";
import { actionAudit } from "@/server/audit/action-context";

export async function saveOrderEmailAlertsAction(formData: FormData) {
  const ctx = await requireFulfillmentPermission();
  await setOrderEmailAlerts(ctx.tenantId, formData.get("orderEmailAlerts") === "true", await actionAudit(ctx));
  revalidatePath("/dashboard/settings/alerts");
}
