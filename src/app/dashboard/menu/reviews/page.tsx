import Link from "next/link";
import { ArrowLeft, Star } from "lucide-react";
import { requireMenuPermission } from "../../menu-permission";
import { listReviewsForModeration, reviewCounts, REPLY_MAX } from "@/server/reviews/service";
import type { ReviewStatus } from "@/server/reviews/schema";
import { approveReviewAction, hideReviewAction, replyToReviewAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";

const TABS: { status: ReviewStatus; label: string }[] = [
  { status: "pending", label: "Waiting" },
  { status: "approved", label: "Published" },
  { status: "hidden", label: "Hidden" },
];

/** G9: the review moderation queue. Nothing a buyer writes is shown until approved here. */
export default async function ReviewsPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const ctx = await requireMenuPermission();
  const { status: raw } = await searchParams;
  const status: ReviewStatus = raw === "approved" || raw === "hidden" ? raw : "pending";
  const [rows, counts] = await Promise.all([listReviewsForModeration(ctx.tenantId, { status, limit: 100 }), reviewCounts(ctx.tenantId)]);

  return (
    <>
      <Link href="/dashboard/menu" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4">
        <ArrowLeft className="size-4" strokeWidth={1.5} /> Menu
      </Link>
      <PageHeader
        eyebrow="Catalog"
        title="Reviews"
        description="Buyers of completed orders rate what they received. Approve a review to show it on your storefront with the buyer's first name; hide it to keep it off. Only approved reviews count toward a product's rating."
      />
      <nav aria-label="Review status" className="mb-4 flex flex-wrap gap-2">
        {TABS.map((tab) => (
          <Link
            key={tab.status}
            href={`/dashboard/menu/reviews?status=${tab.status}`}
            aria-current={tab.status === status ? "page" : undefined}
            className={`rounded-full border px-3 py-1 text-sm ${tab.status === status ? "border-primary bg-primary/10 text-ink" : "text-muted-foreground"}`}
          >
            {tab.label} ({counts[tab.status]})
          </Link>
        ))}
      </nav>
      {rows.length === 0 ? (
        <EmptyState title="Nothing here" description={status === "pending" ? "New reviews appear here for you to approve." : "No reviews in this list."} />
      ) : (
        <div className="grid gap-3 max-w-3xl">
          {rows.map((r) => (
            <Card key={r.id} className="p-4 grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-medium text-ink">{r.productNameEn} <span className="text-muted-foreground" dir="rtl">/ {r.productNameAr}</span></div>
                  <div className="text-xs text-muted-foreground">
                    {r.firstName || "A customer"} · {r.createdAt.toISOString().slice(0, 10)}
                    {r.refunded && <span className="text-destructive"> · Refunded — not shown on the store</span>}
                  </div>
                </div>
                <span className="inline-flex items-center gap-0.5" aria-label={`${r.rating} of 5 stars`}>
                  {[1, 2, 3, 4, 5].map((i) => (
                    <Star key={i} aria-hidden className={`size-4 ${i <= r.rating ? "fill-primary text-primary" : "text-border"}`} strokeWidth={1.5} />
                  ))}
                </span>
              </div>
              {r.body && <p className="whitespace-pre-line text-sm text-ink" dir="auto">{r.body}</p>}
              <div className="flex flex-wrap gap-2">
                {r.status !== "approved" && (
                  <ToastForm action={approveReviewAction.bind(null, r.id)} successMessage="Review published">
                    <SubmitButton size="sm">Approve</SubmitButton>
                  </ToastForm>
                )}
                {r.status !== "hidden" && (
                  <ToastForm action={hideReviewAction.bind(null, r.id)} successMessage="Review hidden">
                    <SubmitButton size="sm" variant="outline">Hide</SubmitButton>
                  </ToastForm>
                )}
              </div>
              <ToastForm action={replyToReviewAction.bind(null, r.id)} successMessage="Reply saved" className="grid gap-1.5">
                <label className="text-xs text-muted-foreground" htmlFor={`reply-${r.id}`}>Public reply (shown under the review; leave empty to remove)</label>
                <textarea id={`reply-${r.id}`} name="reply" defaultValue={r.reply ?? ""} maxLength={REPLY_MAX} rows={2}
                  className="rounded-md border border-input bg-transparent px-3 py-2 text-sm" dir="auto" />
                <div><SubmitButton size="sm" variant="outline">Save reply</SubmitButton></div>
              </ToastForm>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
