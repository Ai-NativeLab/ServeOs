"use client";
import { useActionState, useState } from "react";
import { Star } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { submitReviewAction } from "@/app/_components/storefront/review-actions";

/**
 * G9: one order line's review. Stars are a real radio group (arrow keys move
 * between them, each labelled "n of 5"), so it works without a pointer.
 */
export function ReviewForm({ token, orderItemId, name }: { token: string; orderItemId: string; name: string }) {
  const { t } = useI18n();
  const [state, action, pending] = useActionState(submitReviewAction.bind(null, token, orderItemId), undefined);
  const [rating, setRating] = useState(0);

  if (state?.ok) return <p role="status" className="text-sm text-ink">{t("review.sent")}</p>;

  return (
    <form action={action} className="grid gap-2">
      <fieldset>
        <legend className="text-sm font-medium text-ink">{t("review.ratingLegend", { name })}</legend>
        <div className="mt-1 flex gap-1" dir="ltr">
          {[1, 2, 3, 4, 5].map((n) => (
            <label key={n} className="cursor-pointer">
              <input
                type="radio" name="rating" value={n} required className="peer sr-only"
                checked={rating === n} onChange={() => setRating(n)} aria-label={t("review.star", { n })}
              />
              <Star
                aria-hidden
                className={`size-7 rounded peer-focus-visible:ring-2 peer-focus-visible:ring-ring ${n <= rating ? "fill-primary-ink text-primary-ink" : "text-border"}`}
                strokeWidth={1.5}
              />
            </label>
          ))}
        </div>
      </fieldset>
      <label className="grid gap-1 text-sm">
        <span className="text-muted-foreground">{t("review.bodyLabel")}</span>
        <textarea name="body" maxLength={1000} rows={3} className="rounded-xl border border-input bg-card px-3 py-2 text-sm text-ink" />
      </label>
      {state?.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
      <button
        type="submit" disabled={pending || rating === 0}
        className="justify-self-start rounded-full bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50"
      >
        {t("review.submit")}
      </button>
    </form>
  );
}
