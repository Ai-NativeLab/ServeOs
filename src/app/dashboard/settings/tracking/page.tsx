import { requireTrackingPermission } from "../tracking-permission";
import { getTrackingSettingsView } from "@/server/tracking";
import { updateTrackingSettingsAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

function Field({ id, label, defaultValue, placeholder, hint }: { id: string; label: string; defaultValue?: string | null; placeholder: string; hint?: string }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} name={id} defaultValue={defaultValue ?? ""} placeholder={placeholder} className="font-mono" autoComplete="off" />
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** A write-only secret: the saved value is never rendered, only whether one exists. */
function TokenField({ id, removeId, label, saved, canStore }: { id: string; removeId: string; label: string; saved: boolean; canStore: boolean }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id} name={id} type="password" autoComplete="off" disabled={!canStore}
        placeholder={saved ? "Saved — leave blank to keep it" : "Paste the access token"}
      />
      {saved && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input type="checkbox" name={removeId} /> Remove the saved token
        </label>
      )}
    </div>
  );
}

export default async function TrackingSettingsPage() {
  const { tenantId } = await requireTrackingPermission();
  const s = await getTrackingSettingsView(tenantId);

  return (
    <>
      <PageHeader
        title="Tracking"
        description="Advertising and analytics tags for your storefront. They load only after a shopper accepts the cookie notice."
      />
      <ToastForm action={updateTrackingSettingsAction} successMessage="Tracking settings saved" className="grid max-w-2xl gap-4">
        {!s.canStoreTokens && (
          <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            Server-side tokens cannot be saved until the platform sets TRACKING_SECRET_KEY. Pixel ids still work.
          </p>
        )}
        <Card className="grid gap-3 p-5">
          <h2 className="font-semibold">Meta (Facebook and Instagram)</h2>
          <Field id="metaPixelId" label="Pixel id" defaultValue={s.metaPixelId} placeholder="123456789012345" />
          <TokenField id="metaCapiToken" removeId="removeMetaCapiToken" label="Conversions API access token" saved={s.hasMetaCapiToken} canStore={s.canStoreTokens} />
          <Field
            id="metaTestEventCode" label="Test event code (optional)" defaultValue={s.metaTestEventCode} placeholder="TEST12345"
            hint="From Events Manager → Test events. Clear it when you are done testing."
          />
        </Card>
        <Card className="grid gap-3 p-5">
          <h2 className="font-semibold">TikTok</h2>
          <Field id="tiktokPixelId" label="Pixel code" defaultValue={s.tiktokPixelId} placeholder="CXXXXXXXXXXXXXXXXXXX" />
          <TokenField id="tiktokEventsToken" removeId="removeTiktokEventsToken" label="Events API access token" saved={s.hasTiktokEventsToken} canStore={s.canStoreTokens} />
        </Card>
        <Card className="grid gap-3 p-5">
          <h2 className="font-semibold">Snapchat and Google</h2>
          <Field id="snapPixelId" label="Snap pixel id" defaultValue={s.snapPixelId} placeholder="6abc82ca-4a3a-4391-98ba-0317a8471234" />
          <Field id="ga4MeasurementId" label="GA4 measurement id" defaultValue={s.ga4MeasurementId} placeholder="G-XXXXXXXXXX" />
          <p className="text-xs text-muted-foreground">
            Google Tag Manager containers are not supported: a container can run any script on your store.
          </p>
        </Card>
        <Card className="grid gap-2 p-5">
          <h2 className="font-semibold">When is an order a purchase?</h2>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="purchaseTrigger" value="placed" defaultChecked={s.purchaseTrigger === "placed"} />
            When the shopper places it
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="purchaseTrigger" value="completed" defaultChecked={s.purchaseTrigger === "completed"} />
            When you mark it completed (recommended for cash on delivery)
          </label>
        </Card>
        <div><SubmitButton>Save</SubmitButton></div>
      </ToastForm>
    </>
  );
}
