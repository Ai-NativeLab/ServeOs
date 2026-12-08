import { notFound } from "next/navigation";
import { requireMarketingPermission } from "../../../marketing-permission";
import { previewCampaign, campaignResults, MessagingError } from "@/server/messaging";
import { formatMoney } from "@/lib/money";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { scheduleCampaignAction, cancelCampaignAction } from "../actions";

/** The store's UTC offset in minutes right now, for reading a datetime-local. */
function offsetMinutes(timeZone: string, now = new Date()): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(now).map((x) => [x.type, x.value]));
  const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
  return Math.round((local - now.getTime()) / 60_000);
}

export default async function CampaignPage({ params, searchParams }: {
  params: Promise<{ id: string }>; searchParams: Promise<{ error?: string }>;
}) {
  const ctx = await requireMarketingPermission();
  const { id } = await params;
  const { error } = await searchParams;
  let preview;
  try {
    preview = await previewCampaign(ctx.tenantId, id);
  } catch (e) {
    if (e instanceof MessagingError) notFound();
    throw e;
  }
  const { campaign: c } = preview;
  const results = c.status === "draft" || c.status === "scheduled" ? null : await campaignResults(ctx.tenantId, id);
  const SKIP_LABELS: Record<string, string> = {
    no_consent: "consent withdrawn", opted_out: "replied STOP", frequency_cap: "weekly limit reached",
    plan_limit: "plan's monthly messages used up", template_unavailable: "template no longer approved",
    feature_unavailable: "WhatsApp not on plan", account_unlinked: "no WhatsApp number", cancelled: "campaign cancelled",
  };
  const fmt = (d: Date | null) => (d ? d.toLocaleString("en-GB", { timeZone: ctx.tenant.timezone }) : "—");

  return (
    <>
      <PageHeader eyebrow={`Campaign · ${c.channel === "email" ? "Email" : "WhatsApp"} · ${c.status}`} title={c.name} description={preview.segmentLabel} />
      {error && <p className="mb-4 text-sm text-destructive">{error}</p>}

      <div className="grid gap-4 sm:grid-cols-3 mb-6">
        <Card className="p-5">
          <div className="eyebrow text-muted-foreground">Recipients now</div>
          <div className="font-display text-3xl font-bold text-ink" data-testid="recipients">{preview.recipients}</div>
          <p className="text-xs text-muted-foreground mt-1">Opted in on this channel. Rechecked when each message is sent.</p>
        </Card>
        <Card className="p-5">
          <div className="eyebrow text-muted-foreground">Monthly messages left</div>
          <div className="font-display text-3xl font-bold text-ink">{preview.allowance.remaining}</div>
          <p className="text-xs text-muted-foreground mt-1">of {preview.allowance.limit} on your plan</p>
        </Card>
        <Card className="p-5">
          <div className="eyebrow text-muted-foreground">Schedule</div>
          <div className="text-sm text-ink">{c.scheduledFor ? fmt(c.scheduledFor) : "Not scheduled"}</div>
          {c.startedAt && <div className="text-xs text-muted-foreground">Started {fmt(c.startedAt)}</div>}
          {c.completedAt && <div className="text-xs text-muted-foreground">Finished {fmt(c.completedAt)}</div>}
        </Card>
      </div>

      {results && (
        <Card className="p-5 mb-6">
          <div className="eyebrow text-muted-foreground mb-3">Results</div>
          <dl className="grid grid-cols-2 gap-4 sm:grid-cols-6 text-sm" data-testid="results">
            {([
              ["Recipients", results.recipients], ["Sent", results.sent], ["Delivered", results.delivered],
              ["Failed", results.failed], ["Opted out after", results.optedOutAfter], ["Orders in 7 days", results.orders.count],
            ] as const).map(([k, v]) => (
              <div key={k}><dt className="text-muted-foreground">{k}</dt><dd className="font-display text-2xl font-bold text-ink">{v}</dd></div>
            ))}
          </dl>
          <p className="text-xs text-muted-foreground mt-3">
            Revenue from those orders: {formatMoney(Number(results.orders.revenue), ctx.tenant.currency)}. Orders placed by recipients within 7 days of their message — placed after, not necessarily because of it.
            Delivered counts only what the provider reported.
          </p>
          {Object.keys(results.skipped).length > 0 && (
            <p className="text-xs text-muted-foreground mt-1">
              Not sent: {Object.entries(results.skipped).map(([r, n]) => `${n} ${SKIP_LABELS[r] ?? r}`).join(", ")}.
            </p>
          )}
        </Card>
      )}

      {preview.costWarning && (
        <Card className="p-4 mb-4 border-amber-400">
          <p className="text-sm font-medium text-ink">Cost</p>
          <p className="text-sm text-muted-foreground">{preview.costWarning}{" "}
            <a className="underline" href="https://developers.facebook.com/docs/whatsapp/pricing" target="_blank" rel="noreferrer">Meta pricing</a>
          </p>
        </Card>
      )}
      {preview.warnings.map((w) => <p key={w} className="mb-2 text-sm text-destructive">{w}</p>)}

      <Card className="p-5 mb-6">
        <div className="eyebrow text-muted-foreground mb-2">Preview</div>
        {preview.email && (
          <>
            <p className="text-sm mb-2"><span className="text-muted-foreground">Subject:</span> {preview.email.subject}</p>
            <iframe title="Email preview" sandbox="" srcDoc={preview.email.html} className="w-full h-96 rounded-md border border-border bg-white" />
          </>
        )}
        {preview.whatsapp && (
          <p className="text-sm whitespace-pre-wrap rounded-md bg-muted p-3">
            {preview.whatsapp.body ?? `Template ${preview.whatsapp.templateName} (${preview.whatsapp.language})`}
          </p>
        )}
      </Card>

      {c.status === "draft" && (
        <Card className="p-5 mb-4">
          <form action={scheduleCampaignAction} className="flex flex-wrap items-end gap-3">
            <input type="hidden" name="id" value={c.id} />
            <input type="hidden" name="tzOffsetMinutes" value={offsetMinutes(ctx.tenant.timezone)} />
            <div className="grid gap-1.5">
              <Label htmlFor="at">Send at (store time) — leave empty to send now</Label>
              <Input id="at" name="at" type="datetime-local" />
            </div>
            <Button type="submit">Send / schedule</Button>
          </form>
          <p className="text-xs text-muted-foreground mt-2">Nothing is sent during quiet hours; sending starts when they end. Each customer gets at most the weekly number of offers you set.</p>
        </Card>
      )}
      {(c.status === "draft" || c.status === "scheduled" || c.status === "sending") && (
        <form action={cancelCampaignAction}>
          <input type="hidden" name="id" value={c.id} />
          <Button type="submit" variant="outline">Cancel campaign</Button>
        </form>
      )}
    </>
  );
}
