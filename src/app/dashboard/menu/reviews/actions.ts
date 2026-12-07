"use server";
import { revalidatePath } from "next/cache";
import { requireMenuPermission } from "../../menu-permission";
import { approveReview, hideReview, replyToReview } from "@/server/reviews/service";
import { actionAudit } from "@/server/audit/action-context";

export async function approveReviewAction(reviewId: string) {
  const ctx = await requireMenuPermission();
  await approveReview(ctx.tenantId, reviewId, await actionAudit(ctx));
  revalidatePath("/dashboard/menu/reviews");
}

export async function hideReviewAction(reviewId: string) {
  const ctx = await requireMenuPermission();
  await hideReview(ctx.tenantId, reviewId, await actionAudit(ctx));
  revalidatePath("/dashboard/menu/reviews");
}

export async function replyToReviewAction(reviewId: string, formData: FormData) {
  const ctx = await requireMenuPermission();
  await replyToReview(ctx.tenantId, reviewId, String(formData.get("reply") ?? ""), await actionAudit(ctx));
  revalidatePath("/dashboard/menu/reviews");
}
