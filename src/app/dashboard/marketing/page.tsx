import Link from "next/link";
import { requireMarketingPermission } from "../marketing-permission";
import { getMessagingSettings, consentCounts, listCampaigns } from "@/server/messaging";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { updateMessagingSettingsAction } from "./actions";

export default async function MarketingPage({ searchParams }: { searchParams: Promise<{ saved?: string; error?: string }> }) {
  const ctx = await requireMarketingPermission();
  const { saved, error } = await searchParams;
  const [settings, counts, campaigns] = await Promise.all([
    getMessagingSettings(ctx.tenantId), consentCounts(ctx.tenantId), listCampaigns(ctx.tenantId),
  ]);

  return (
    <>
      <PageHeader
        eyebrow="Customers"
        title="Marketing"
        description="Order emails, offers consent and campaigns. Offers go only to customers who ticked the offers box at checkout."
        action={settings.marketingEnabled ? <Button asChild><Link href="/dashboard/marketing/campaigns/new">New campaign</Link></Button> : undefined}
      />
      {saved && <p className="mb-4 text-sm text-primary">Saved.</p>}
      {error && <p className="mb-4 text-sm text-destructive">{error}</p>}

      <div className="grid gap-4 sm:grid-cols-2 mb-6">
        <Card className="p-5">
          <div className="eyebrow text-muted-foreground">Opted in to offers by email</div>
          <div className="font-display text-3xl font-bold text-ink" data-testid="optin-email">{counts.email}</div>
        </Card>
        <Card className="p-5">
          <div className="eyebrow text-muted-foreground">Opted in to offers on WhatsApp</div>
          <div className="font-display text-3xl font-bold text-ink" data-testid="optin-whatsapp">{counts.whatsapp}</div>
          <p className="text-xs text-muted-foreground mt-1">Numbers that replied STOP are not counted.</p>
        </Card>
      </div>

      {campaigns.length > 0 && (
        <Card className="p-0 mb-6">
          <ul className="divide-y divide-border">
            {campaigns.map((c) => (
              <li key={c.id} className="flex items-center justify-between px-5 py-3 text-sm">
                <Link className="font-medium text-ink underline-offset-2 hover:underline" href={`/dashboard/marketing/campaigns/${c.id}`}>{c.name}</Link>
                <span className="text-muted-foreground">{c.channel === "email" ? "Email" : "WhatsApp"} · {c.status}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card className="p-5">
        <form action={updateMessagingSettingsAction} className="grid gap-4">
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" name="orderEmailsEnabled" defaultChecked={settings.orderEmailsEnabled} className="mt-1" />
            <span>
              <span className="font-medium">Email customers about their orders</span>
              <span className="block text-xs text-muted-foreground">Received, confirmed, ready, on its way, cancelled — to customers who give an email at checkout. Not offers.</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" name="marketingEnabled" defaultChecked={settings.marketingEnabled} className="mt-1" />
            <span>
              <span className="font-medium">Ask for offers consent at checkout and run campaigns</span>
              <span className="block text-xs text-muted-foreground">Adds an unticked “Send me offers” box. Each campaign message counts against your plan’s monthly messages.</span>
            </span>
          </label>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="grid gap-1.5">
              <Label htmlFor="quietStartHour">Quiet hours start (0–23)</Label>
              <Input id="quietStartHour" name="quietStartHour" type="number" min={0} max={23} defaultValue={settings.quietStartHour} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="quietEndHour">Quiet hours end (0–23)</Label>
              <Input id="quietEndHour" name="quietEndHour" type="number" min={0} max={23} defaultValue={settings.quietEndHour} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="frequencyCapPerWeek">Offers per customer per 7 days (1–7)</Label>
              <Input id="frequencyCapPerWeek" name="frequencyCapPerWeek" type="number" min={1} max={7} defaultValue={settings.frequencyCapPerWeek} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">No offer is sent during quiet hours (your store’s time zone); sending resumes when they end.</p>
          <div><Button type="submit">Save</Button></div>
        </form>
      </Card>
    </>
  );
}
