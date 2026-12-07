"use server";
import { getI18n } from "@/lib/i18n/server";
import type { MessageKey } from "@/lib/i18n";
import { listApprovedReviews, submitReview, type StorefrontReview } from "@/server/reviews/service";
import { isUuid } from "@/lib/uuid";
import { storefrontOrigin, storefrontTenantFromHost } from "./storefront-host";

/** The product sheet's review list — approved reviews of a product of THIS store. */
export async function loadProductReviewsAction(productId: string): Promise<StorefrontReview[]> {
  const tenant = await storefrontTenantFromHost();
  if (!tenant || !isUuid(productId)) return [];
  return listApprovedReviews(tenant.id, productId);
}

const ERRORS: Record<string, MessageKey> = {
  invalid: "review.errInvalid",
  rate_limited: "review.errRateLimited",
  not_found: "review.errNotFound",
  not_completed: "review.errNotCompleted",
  already_reviewed: "review.errAlready",
  refunded: "review.errRefunded",
};

/**
 * A review from the order page. The status token in the URL the buyer holds is
 * the proof of purchase; the server checks it names a COMPLETED order that
 * owns this line. Bound to (token, orderItemId) by the page.
 */
export async function submitReviewAction(
  token: string, orderItemId: string, _prev: { ok?: boolean; error?: string } | undefined, formData: FormData,
): Promise<{ ok?: boolean; error?: string }> {
  const { t } = await getI18n();
  const tenant = await storefrontTenantFromHost();
  if (!tenant) return { error: t("review.errNotFound") };
  const res = await submitReview(tenant.id, {
    statusToken: token,
    orderItemId,
    rating: Number(formData.get("rating")),
    body: String(formData.get("body") ?? ""),
  }, await storefrontOrigin());
  if (!res.ok) return { error: t(ERRORS[res.code]) };
  // No revalidatePath: re-rendering the page would swap this form for the
  // "you rated this" line before the buyer reads the thank-you. A reload shows it.
  return { ok: true };
}
