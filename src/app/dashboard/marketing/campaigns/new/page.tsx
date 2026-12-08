import { requireMarketingPermission } from "../../../marketing-permission";
import { listMarketingTemplates, getMessagingSettings } from "@/server/messaging";
import { listCategories, listProducts } from "@/server/catalog/service";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { createCampaignAction } from "../actions";

const select = "h-9 rounded-md border border-input bg-transparent px-3 text-sm";

export default async function NewCampaignPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const ctx = await requireMarketingPermission();
  const { error } = await searchParams;
  const [settings, templates, categories, products] = await Promise.all([
    getMessagingSettings(ctx.tenantId), listMarketingTemplates(ctx.tenantId),
    listCategories(ctx.tenantId), listProducts(ctx.tenantId),
  ]);
  if (!settings.marketingEnabled) {
    return <EmptyState title="Campaigns are off" description="Turn on offers consent and campaigns in Marketing first." />;
  }

  return (
    <>
      <PageHeader eyebrow="Marketing" title="New campaign" description="One offer, one group of customers, one channel. You will see a preview and the recipient count before anything is sent." />
      {error && <p className="mb-4 text-sm text-destructive">{error}</p>}
      <Card className="p-5">
        <form action={createCampaignAction} className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="name">Name (only you see this)</Label>
            <Input id="name" name="name" required maxLength={120} />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="channel">Channel</Label>
              <select id="channel" name="channel" className={select} defaultValue="email">
                <option value="email">Email</option>
                <option value="whatsapp" disabled={templates.length === 0}>WhatsApp{templates.length === 0 ? " (no approved marketing template)" : ""}</option>
              </select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="segmentKind">Who</Label>
              <select id="segmentKind" name="segmentKind" className={select} defaultValue="all">
                <option value="all">All customers who opted in</option>
                <option value="repeat">Repeat buyers (2+ completed orders)</option>
                <option value="lapsed">Lapsed buyers (no order in N days)</option>
                <option value="product">Buyers of a product</option>
                <option value="category">Buyers of a category</option>
              </select>
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="grid gap-1.5">
              <Label htmlFor="days">Lapsed: days without an order</Label>
              <Input id="days" name="days" type="number" min={1} max={3650} defaultValue={60} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="productId">Product</Label>
              <select id="productId" name="productId" className={select}>
                <option value="">—</option>
                {products.map((p) => <option key={p.id} value={p.id}>{p.nameEn}</option>)}
              </select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="categoryId">Category</Label>
              <select id="categoryId" name="categoryId" className={select}>
                <option value="">—</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.nameEn}</option>)}
              </select>
            </div>
          </div>

          <fieldset className="grid gap-3 rounded-md border border-border p-4">
            <legend className="px-1 text-sm font-medium">Email</legend>
            <div className="grid gap-1.5">
              <Label htmlFor="emailSubject">Subject</Label>
              <Input id="emailSubject" name="emailSubject" maxLength={150} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="emailBody">Message (plain text — your store name goes on top, an unsubscribe link at the bottom)</Label>
              <Textarea id="emailBody" name="emailBody" rows={6} maxLength={5000} />
            </div>
          </fieldset>

          <fieldset className="grid gap-3 rounded-md border border-border p-4">
            <legend className="px-1 text-sm font-medium">WhatsApp</legend>
            <p className="text-xs text-muted-foreground">Only approved marketing templates from your default number are listed. Create them in Meta’s WhatsApp Manager, then press Refresh in Settings → WhatsApp.</p>
            <div className="grid gap-1.5">
              <Label htmlFor="template">Template</Label>
              <select id="template" name="template" className={select}>
                <option value="|">—</option>
                {templates.map((t) => (
                  <option key={`${t.name}|${t.language}`} value={`${t.name}|${t.language}`}>
                    {t.name} ({t.language}) — {t.paramCount} value{t.paramCount === 1 ? "" : "s"}: {t.bodyText ?? ""}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="templateParams">Values for {"{{1}}"}, {"{{2}}"}… — one per line</Label>
              <Textarea id="templateParams" name="templateParams" rows={3} />
            </div>
          </fieldset>
          <div><Button type="submit">Save and preview</Button></div>
        </form>
      </Card>
    </>
  );
}
