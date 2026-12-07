"use client";
import { useEffect, useState } from "react";
import { Star } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import type { StorefrontReview } from "@/server/reviews/service";
import { loadProductReviewsAction } from "./review-actions";

/** The rating line under a product's name: "4.5 ★ · 12 reviews". Nothing until a review is approved. */
export function RatingSummary({ rating }: { rating: { average: number; count: number } | null }) {
  const { t, tn } = useI18n();
  if (!rating || rating.count === 0) return null;
  return (
    <span className="inline-flex items-center gap-1 text-sm text-muted-foreground" aria-label={t("reviews.ratingAria", { average: rating.average })}>
      <span aria-hidden>{tn("reviews.summary", rating.count, { average: rating.average })}</span>
    </span>
  );
}

function Stars({ n }: { n: number }) {
  return (
    <span className="inline-flex" dir="ltr" aria-hidden>
      {[1, 2, 3, 4, 5].map((i) => (
        <Star key={i} className={`size-3.5 ${i <= n ? "fill-primary-ink text-primary-ink" : "text-border"}`} strokeWidth={1.5} />
      ))}
    </span>
  );
}

/**
 * One approved review. A reviewer with no publishable name (the order carried a
 * phone number or an email address as the name) shows the neutral label.
 */
export function ReviewItem({ review: r }: { review: StorefrontReview }) {
  const { t, locale } = useI18n();
  return (
    <li className="rounded-xl border border-border p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-ink" dir="auto">{r.firstName ?? t("reviews.anonymous")}</span>
        <span className="flex items-center gap-2">
          <span className="sr-only">{t("review.star", { n: r.rating })}</span>
          <Stars n={r.rating} />
          <time className="text-xs text-muted-foreground" dateTime={r.createdAt}>
            {new Date(r.createdAt).toLocaleDateString(locale === "ar" ? "ar-EG" : "en-GB")}
          </time>
        </span>
      </div>
      {r.body && <p className="mt-1.5 whitespace-pre-line text-ink" dir="auto">{r.body}</p>}
      {r.reply && (
        <div className="mt-2 rounded-lg bg-secondary px-3 py-2">
          <div className="text-xs font-medium text-muted-foreground">{t("reviews.storeReply")}</div>
          <p className="mt-0.5 whitespace-pre-line text-ink" dir="auto">{r.reply}</p>
        </div>
      )}
    </li>
  );
}

/**
 * G9: approved reviews of the open product, loaded when the sheet opens (the
 * menu itself carries only the average and count). Reviewer first name only;
 * text is plain and React escapes it.
 */
export function ProductReviews({ productId, rating }: { productId: string; rating: { average: number; count: number } | null }) {
  const { t, locale } = useI18n();
  const [state, setState] = useState<{ id: string; reviews: StorefrontReview[] | null; failed: boolean } | null>(null);
  const has = Boolean(rating && rating.count > 0);

  useEffect(() => {
    if (!has) return;
    let live = true;
    loadProductReviewsAction(productId)
      .then((reviews) => { if (live) setState({ id: productId, reviews, failed: false }); })
      .catch(() => { if (live) setState({ id: productId, reviews: null, failed: true }); });
    return () => { live = false; };
  }, [productId, has]);

  if (!has) return null;
  const current = state?.id === productId ? state : null;

  return (
    <section className="mt-6" aria-labelledby={`reviews-${productId}`}>
      <div className="flex items-baseline justify-between gap-3">
        <h3 id={`reviews-${productId}`} className="eyebrow text-ink">{t("reviews.title")}</h3>
        <RatingSummary rating={rating} />
      </div>
      {!current && <p className="mt-2 text-sm text-muted-foreground">{t("reviews.loading")}</p>}
      {current?.failed && <p className="mt-2 text-sm text-muted-foreground">{t("reviews.loadFailed")}</p>}
      {current?.reviews && current.reviews.length === 0 && <p className="mt-2 text-sm text-muted-foreground">{t("reviews.empty")}</p>}
      {current?.reviews && current.reviews.length > 0 && (
        <ul className="mt-3 space-y-3">
          {current.reviews.map((r) => (
            <ReviewItem key={r.id} review={r} />
          ))}
        </ul>
      )}
    </section>
  );
}
