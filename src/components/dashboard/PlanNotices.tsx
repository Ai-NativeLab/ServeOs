import Link from "next/link";
import { TriangleAlert } from "lucide-react";
import type { PlanNotice } from "@/server/entitlements";
import { planNoticeCopy } from "./plan-notice-copy";

/**
 * The merchant's upgrade prompt: shown above every dashboard page while the
 * plan needs attention (trial ended, payment overdue, a monthly cap close or
 * used up). Renders nothing when there is nothing to say.
 */
export function PlanNotices({ notices, showCta = true }: { notices: PlanNotice[]; showCta?: boolean }) {
  if (notices.length === 0) return null;
  return (
    <div className="grid gap-2 mb-4" role="status">
      {notices.map((notice, i) => {
        const copy = planNoticeCopy(notice);
        const tone = copy.tone === "critical"
          ? "border-destructive/40 bg-destructive/5"
          : "border-status-pending/40 bg-status-pending/5";
        return (
          <div key={i} className={`flex flex-wrap items-start gap-3 rounded-lg border px-4 py-3 ${tone}`}>
            <TriangleAlert className="size-4 mt-0.5 shrink-0 text-ink" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-ink">{copy.title}</p>
              <p className="text-sm text-muted-foreground">{copy.body}</p>
            </div>
            {showCta && (
              <Link href="/dashboard/settings/billing" className="text-sm font-semibold text-primary underline underline-offset-4 shrink-0">
                {copy.cta}
              </Link>
            )}
          </div>
        );
      })}
    </div>
  );
}
