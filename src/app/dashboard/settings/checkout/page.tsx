import { ArrowDown, ArrowUp, Lock } from "lucide-react";
import { requireFulfillmentPermission } from "../fulfillment-permission";
import { getCheckoutFields } from "@/server/checkout-config";
import { checkoutFieldLabel } from "@/lib/checkout-fields";
import { saveCheckoutFieldAction, moveCheckoutFieldAction, setFollowUpDelayAction } from "./actions";
import { getTenantSettings } from "@/server/tenancy/settings";
import { DEFAULT_FOLLOW_UP_MINUTES } from "@/server/missed-orders";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Settings → Checkout (G4, #226): which fields the storefront checkout asks for, and in what order. */
export default async function CheckoutSettingsPage() {
  const ctx = await requireFulfillmentPermission();
  const [fields, settings] = await Promise.all([getCheckoutFields(ctx.tenantId), getTenantSettings(ctx.tenantId)]);

  return (
    <>
      <PageHeader
        eyebrow="Settings"
        title="Checkout fields"
        description="Choose what your checkout asks for, label it in both languages, and set the order. Name and phone are always asked. Changes apply to your storefront immediately."
      />
      <Card className="p-4 mb-4 max-w-3xl">
        <h2 className="eyebrow text-primary mb-1">Missed-order follow-up</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          When a shopper who ticked the WhatsApp box leaves without ordering, one message with a link back to their cart is sent after this delay.
          It needs WhatsApp connect, which is not on this version yet: until then nothing is sent.
        </p>
        <ToastForm action={setFollowUpDelayAction} successMessage="Delay saved" className="flex items-end gap-2">
          <div className="grid gap-1.5">
            <Label htmlFor="follow-up-minutes">Delay (minutes)</Label>
            <Input id="follow-up-minutes" name="minutes" type="number" min={0} max={1440} defaultValue={settings.missedOrderFollowUpMinutes ?? DEFAULT_FOLLOW_UP_MINUTES} className="w-28" />
          </div>
          <SubmitButton variant="outline" size="sm">Save</SubmitButton>
        </ToastForm>
      </Card>
      <div className="grid gap-3 max-w-3xl">
        {fields.map((f, i) => (
          <Card key={f.key} className="p-4" data-testid={`checkout-field-${f.key}`}>
            <div className="flex items-center justify-between gap-3 mb-3">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-ink">{checkoutFieldLabel(f, "en")}</span>
                <span className="font-mono text-xs text-muted-foreground">{f.key}</span>
                {f.locked && <Lock className="size-3.5 text-muted-foreground" aria-label="Always asked" />}
                {!f.active && <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">Hidden</span>}
              </div>
              <div className="flex gap-1">
                <ToastForm action={moveCheckoutFieldAction.bind(null, f.key, "up")} successMessage="Moved up">
                  <SubmitButton variant="ghost" size="sm" disabled={i === 0} aria-label={`Move ${f.key} up`}><ArrowUp className="size-4" /></SubmitButton>
                </ToastForm>
                <ToastForm action={moveCheckoutFieldAction.bind(null, f.key, "down")} successMessage="Moved down">
                  <SubmitButton variant="ghost" size="sm" disabled={i === fields.length - 1} aria-label={`Move ${f.key} down`}><ArrowDown className="size-4" /></SubmitButton>
                </ToastForm>
              </div>
            </div>
            <ToastForm action={saveCheckoutFieldAction} successMessage="Checkout field saved" className="grid gap-3">
              <input type="hidden" name="key" value={f.key} />
              <div className="flex flex-wrap gap-4 text-sm">
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" name="active" defaultChecked={f.active} disabled={f.locked} className="size-4" /> Show at checkout
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" name="required" defaultChecked={f.required} disabled={f.locked} className="size-4" /> Required
                </label>
                {f.key === "email" && (
                  <label className="flex items-center gap-1.5">
                    <input type="checkbox" name="receiptEmail" defaultChecked={f.receiptEmail === true} className="size-4" /> Send the tax receipt to this address
                  </label>
                )}
                {/* A disabled checkbox is not submitted: locked fields post their fixed values. */}
                {f.locked && <><input type="hidden" name="active" value="on" /><input type="hidden" name="required" value="on" /></>}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label htmlFor={`${f.key}-labelEn`}>Label (English)</Label>
                  <Input id={`${f.key}-labelEn`} name="labelEn" defaultValue={f.labelEn ?? ""} placeholder={checkoutFieldLabel({ ...f, labelEn: null }, "en")} maxLength={60} />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${f.key}-labelAr`}>Label (Arabic)</Label>
                  <Input id={`${f.key}-labelAr`} name="labelAr" dir="rtl" defaultValue={f.labelAr ?? ""} placeholder={checkoutFieldLabel({ ...f, labelAr: null }, "ar")} maxLength={60} />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${f.key}-placeholderEn`}>Placeholder (English)</Label>
                  <Input id={`${f.key}-placeholderEn`} name="placeholderEn" defaultValue={f.placeholderEn ?? ""} maxLength={80} />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={`${f.key}-placeholderAr`}>Placeholder (Arabic)</Label>
                  <Input id={`${f.key}-placeholderAr`} name="placeholderAr" dir="rtl" defaultValue={f.placeholderAr ?? ""} maxLength={80} />
                </div>
              </div>
              {f.key === "email" && (
                <p className="text-xs text-muted-foreground" data-testid="receipt-email-rule">
                  Tax receipts (ETA) go only to an address the shopper gives for that purpose. Tick &ldquo;Send the tax receipt to this
                  address&rdquo; only if this field asks for the buyer&rsquo;s own email; your checkout then asks for one email instead of two.
                  If you relabel this field for anything else (a gift recipient, a company contact), leave it unticked: the checkout keeps
                  its own tax-receipt email input and this address is stored with the order only.
                </p>
              )}
              <div><SubmitButton variant="outline" size="sm">Save</SubmitButton></div>
            </ToastForm>
          </Card>
        ))}
      </div>
    </>
  );
}
