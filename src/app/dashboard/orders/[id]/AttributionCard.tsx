import { Card } from "@/components/ui/card";
import { formatDayTime } from "@/lib/datetime";
import type { OrderAttributionView } from "@/server/tracking/attribution";

/** G1: where a web order came from. Rendered as text (React escapes it) — the
 *  values are shopper-supplied, length-bound and sanitised at placement. */
export function AttributionCard({ attribution, timezone }: { attribution: OrderAttributionView; timezone: string }) {
  const a = attribution;
  const rows: [string, string | null][] = [
    ["Source", a.source],
    ["Medium", a.utmMedium],
    ["Campaign", a.utmCampaign],
    ["Term", a.utmTerm],
    ["Content", a.utmContent],
    ["Click id", a.fbclid ? "Meta (fbclid)" : a.ttclid ? "TikTok (ttclid)" : a.gclid ? "Google (gclid)" : null],
    ["Referrer", a.referrer],
    ["Landing page", a.landingPath],
    ["First visit", a.firstSeenAt ? formatDayTime(a.firstSeenAt, timezone) : null],
    ["Ad consent", a.adConsent ? "Accepted" : "Not given"],
  ];
  return (
    <Card className="p-5 mb-4" data-testid="order-attribution">
      <h2 className="eyebrow text-primary mb-3">Attribution</h2>
      <dl className="grid gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[max-content_1fr]">
        {rows.filter(([, v]) => v).map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="break-all text-ink">{value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
