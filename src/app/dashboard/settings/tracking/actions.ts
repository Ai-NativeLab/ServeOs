"use server";
import { revalidatePath } from "next/cache";
import { requireTrackingPermission } from "../tracking-permission";
import { updateTrackingSettings, TrackingSettingsInputError } from "@/server/tracking";
import { actionAudit } from "@/server/audit/action-context";
import { trackingFormInput } from "./form-input";

export async function updateTrackingSettingsAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireTrackingPermission();
  try {
    await updateTrackingSettings(ctx.tenantId, trackingFormInput(formData), await actionAudit(ctx));
  } catch (e) {
    // Field messages only — they describe the expected SHAPE, never echo input.
    if (e instanceof TrackingSettingsInputError) return { error: e.issues.map((i) => i.message).join("; ") };
    throw e;
  }
  revalidatePath("/dashboard/settings/tracking");
}
