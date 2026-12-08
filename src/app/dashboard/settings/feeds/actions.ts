"use server";
import { revalidatePath } from "next/cache";
import { requireFeedsPermission } from "../feeds-permission";
import { setFeedsEnabled, rotateFeedKey, refreshFeed } from "@/server/feeds";
import { actionAudit } from "@/server/audit/action-context";
import { domainErrorValue } from "../../action-errors";
import { feedsFormInput, feedVendorFromForm } from "./form-input";

const PATH = "/dashboard/settings/feeds";

export async function updateFeedsAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireFeedsPermission();
  await setFeedsEnabled(ctx.tenantId, feedsFormInput(formData), await actionAudit(ctx));
  revalidatePath(PATH);
}

export async function rotateFeedKeyAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireFeedsPermission();
  if (formData.get("confirm") !== "on") return { error: "Tick the box to confirm: the old feed URLs stop working at once." };
  await rotateFeedKey(ctx.tenantId, await actionAudit(ctx));
  revalidatePath(PATH);
}

export async function refreshFeedAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireFeedsPermission();
  const vendor = feedVendorFromForm(formData);
  if (!vendor) return { error: "Unknown feed." };
  try {
    await refreshFeed(ctx.tenantId, vendor, await actionAudit(ctx));
  } catch (e) {
    // A feed fetch is rebuilding the same feed (FeedBusyError): say so.
    return domainErrorValue(e);
  }
  revalidatePath(PATH);
}
