import { requireFeedsPermission } from "../feeds-permission";
import { getFeedSettingsView, type FeedVendorView } from "@/server/feeds";
import { updateFeedsAction, rotateFeedKeyAction, refreshFeedAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { CopyLinkButton } from "@/components/dashboard/CopyLinkButton";
import { Card } from "@/components/ui/card";
import { buildTenantUrl } from "@/lib/urls";
import { formatDayTime } from "@/lib/datetime";

const VENDOR_LABEL: Record<FeedVendorView["vendor"], { name: string; where: string }> = {
  meta: { name: "Meta (Facebook and Instagram)", where: "Commerce Manager → Catalog → Data sources → Data feed → scheduled feed URL" },
  google: { name: "Google Merchant Center", where: "Products → Add products → From a file → scheduled fetch" },
  tiktok: { name: "TikTok", where: "Catalog manager → Products → Add products → Data feed schedule" },
};

const REASON_LABEL: Record<string, string> = {
  missing_image: "No image",
  missing_price: "No price",
  prescription_only: "Prescription-only medicine (never advertised)",
  unit_priced: "Priced per unit of measure",
};

export default async function FeedsSettingsPage() {
  const { tenantId, tenant } = await requireFeedsPermission();
  const view = await getFeedSettingsView(tenantId);
  const urlFor = (file: string) => (view.feedKey ? buildTenantUrl(tenant.slug, `/feeds/${view.feedKey}/${file}`) : null);

  return (
    <>
      <PageHeader
        title="Product feeds"
        description="Catalog feeds that Meta, Google and TikTok fetch from your store. They list your published products in your store's default language, refreshed when your catalog changes and at least every hour."
      />
      <div className="grid max-w-3xl gap-4">
        <ToastForm action={updateFeedsAction} successMessage="Product feeds saved" className="grid gap-4">
          {view.vendors.map((v) => {
            const url = urlFor(v.file);
            return (
              <Card key={v.vendor} className="grid gap-3 p-5" data-testid={`feed-${v.vendor}`}>
                <label className="flex items-center gap-2 font-semibold">
                  <input type="checkbox" name={v.vendor} defaultChecked={v.enabled} /> {VENDOR_LABEL[v.vendor].name}
                </label>
                {v.enabled && url ? (
                  <div className="grid gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="break-all rounded bg-muted px-2 py-1 text-xs" data-testid={`feed-url-${v.vendor}`}>{url}</code>
                      <CopyLinkButton value={url} />
                    </div>
                    <p className="text-xs text-muted-foreground">Paste it in {VENDOR_LABEL[v.vendor].where}.</p>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">Off. Tick the box and save to get this feed&apos;s URL.</p>
                )}
                <FeedRunSummary v={v} timeZone={tenant.timezone} />
              </Card>
            );
          })}
          <div><SubmitButton>Save</SubmitButton></div>
        </ToastForm>

        {view.vendors.some((v) => v.enabled) && (
          <Card className="grid gap-3 p-5">
            <h2 className="font-semibold">Refresh now</h2>
            <p className="text-sm text-muted-foreground">Rebuild a feed immediately to check what it lists and what it leaves out.</p>
            <div className="flex flex-wrap gap-2">
              {view.vendors.filter((v) => v.enabled).map((v) => (
                <ToastForm key={v.vendor} action={refreshFeedAction} successMessage="Feed refreshed">
                  <input type="hidden" name="vendor" value={v.vendor} />
                  <SubmitButton variant="outline">Refresh {VENDOR_LABEL[v.vendor].name.split(" ")[0]}</SubmitButton>
                </ToastForm>
              ))}
            </div>
          </Card>
        )}

        {view.feedKey && (
          <Card className="grid gap-3 p-5">
            <h2 className="font-semibold">Rotate feed URLs</h2>
            <p className="text-sm text-muted-foreground">
              Issues new URLs for every feed. The old URLs stop working at once, so paste the new ones into each catalog manager.
            </p>
            <ToastForm action={rotateFeedKeyAction} successMessage="Feed URLs rotated" className="grid gap-2">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="confirm" required /> I understand the old feed URLs stop working
              </label>
              <div><SubmitButton variant="destructive">Rotate URLs</SubmitButton></div>
            </ToastForm>
          </Card>
        )}
      </div>
    </>
  );
}

function FeedRunSummary({ v, timeZone }: { v: FeedVendorView; timeZone: string }) {
  if (!v.run) return <p className="text-xs text-muted-foreground">Not generated yet.</p>;
  return (
    <div className="grid gap-1 text-sm" data-testid={`feed-run-${v.vendor}`}>
      <p>
        Last generated {formatDayTime(v.run.generatedAt, timeZone)} · <strong>{v.run.itemCount}</strong> items
        {v.run.skippedCount > 0 && <> · <strong>{v.run.skippedCount}</strong> skipped</>}
      </p>
      {v.run.skipped.length > 0 && (
        <ul className="grid gap-0.5 text-xs text-muted-foreground">
          {v.run.skipped.map((k) => (
            <li key={k.productId}>{k.name} — {REASON_LABEL[k.reason] ?? k.reason}</li>
          ))}
          {v.run.skippedCount > v.run.skipped.length && <li>…and {v.run.skippedCount - v.run.skipped.length} more</li>}
        </ul>
      )}
    </div>
  );
}
