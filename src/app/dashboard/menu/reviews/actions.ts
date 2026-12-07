"use server";
import { revalidatePath } from "next/cache";
import { requireMenuPermission } from "../../menu-permission";
import { approveReview, hideReview, replyToReview } from "@/server/reviews/service";
import { actionAudit } from "@/server/audit/action-context";
import { domainErrorValue } from "../../action-errors";

// A malformed or unknown id is a ReviewNotFoundError from the service, returned
// as `{ error }` (the toast shows it) rather than thrown as a server error.

export async function approveReviewAction(reviewId: string): Promise<void | { error: string }> {
  const ctx = await requireMenuPermission();
  try {
    await approveReview(ctx.tenantId, reviewId, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/menu/reviews");
}

export async function hideReviewAction(reviewId: string): Promise<void | { error: string }> {
  const ctx = await requireMenuPermission();
  try {
    await hideReview(ctx.tenantId, reviewId, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/menu/reviews");
}

export async function replyToReviewAction(reviewId: string, formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireMenuPermission();
  try {
    await replyToReview(ctx.tenantId, reviewId, String(formData.get("reply") ?? ""), await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/menu/reviews");
}
