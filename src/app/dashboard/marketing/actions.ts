"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireMarketingPermission } from "../marketing-permission";
import { actionAudit } from "@/server/audit/action-context";
import { updateMessagingSettings } from "@/server/messaging";

function hour(v: FormDataEntryValue | null): number | undefined {
  if (v === null || v === "") return undefined;
  return Number(v);
}

export async function updateMessagingSettingsAction(formData: FormData): Promise<void> {
  const ctx = await requireMarketingPermission();
  const audit = await actionAudit(ctx);
  try {
    await updateMessagingSettings(
      { tenantId: ctx.tenantId, userId: ctx.user.id, roleKeys: ctx.roleKeys, fingerprint: audit.fingerprint },
      {
        orderEmailsEnabled: formData.get("orderEmailsEnabled") === "on",
        marketingEnabled: formData.get("marketingEnabled") === "on",
        quietStartHour: hour(formData.get("quietStartHour")),
        quietEndHour: hour(formData.get("quietEndHour")),
        frequencyCapPerWeek: hour(formData.get("frequencyCapPerWeek")),
      },
    );
  } catch (e) {
    redirect(`/dashboard/marketing?error=${encodeURIComponent(e instanceof Error ? e.message : "Could not save")}`);
  }
  revalidatePath("/dashboard/marketing");
  redirect("/dashboard/marketing?saved=1");
}
