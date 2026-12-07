import { Plus } from "lucide-react";
import { requireFulfillmentPermission } from "../fulfillment-permission";
import { listShippingZones, MAX_ETA_DAYS, type ShippingZone } from "@/server/shipping";
import { getCapabilities, selectStorefrontTemplate, type VerticalId } from "@/server/verticals";
import { createZoneAction, updateZoneAction, setZoneActiveAction, deleteZoneAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

/** The add and edit forms share one set of fields; `zone` pre-fills an edit. */
function ZoneFields({ zone, idPrefix }: { zone?: ShippingZone; idPrefix: string }) {
  const id = (f: string) => `${idPrefix}-${f}`;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="grid gap-1.5">
        <Label htmlFor={id("nameEn")}>Zone name (English)</Label>
        <Input id={id("nameEn")} name="nameEn" placeholder="Cairo & Giza" defaultValue={zone?.nameEn} required />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={id("nameAr")}>Zone name (Arabic)</Label>
        <Input id={id("nameAr")} name="nameAr" dir="rtl" placeholder="القاهرة والجيزة" defaultValue={zone?.nameAr} required />
      </div>
      <div className="grid gap-1.5 sm:col-span-2">
        <Label htmlFor={id("areas")}>Governorates or areas</Label>
        <Textarea
          id={id("areas")}
          name="areas"
          rows={3}
          placeholder={"Cairo\nGiza"}
          defaultValue={zone?.areas.join("\n")}
          required
        />
        <span className="text-[11px] text-muted-foreground">
          One per line or separated by commas. Shoppers pick from these at checkout, spelled as you write them.
        </span>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={id("fee")}>Shipping fee</Label>
        <Input id={id("fee")} name="fee" type="number" step="0.01" min="0" placeholder="50" defaultValue={zone ? Number(zone.fee) : undefined} />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={id("threshold")}>Free shipping from (optional)</Label>
        <Input
          id={id("threshold")}
          name="freeShippingThreshold"
          type="number"
          step="0.01"
          min="0"
          placeholder="Order subtotal"
          defaultValue={zone?.freeShippingThreshold != null ? Number(zone.freeShippingThreshold) : undefined}
        />
      </div>
      <div className="grid gap-1.5 sm:col-span-2">
        <Label htmlFor={id("etaMin")}>Delivery estimate (days)</Label>
        <div className="flex items-center gap-2">
          <Input id={id("etaMin")} name="etaMinDays" type="number" min="1" max={MAX_ETA_DAYS} step="1" placeholder="2" defaultValue={zone?.etaMinDays} className="w-24" required aria-label="Minimum days" />
          <span className="text-muted-foreground">to</span>
          <Input name="etaMaxDays" type="number" min="1" max={MAX_ETA_DAYS} step="1" placeholder="4" defaultValue={zone?.etaMaxDays} className="w-24" required aria-label="Maximum days" />
        </div>
      </div>
    </div>
  );
}

export default async function ShippingSettingsPage() {
  const { tenantId, tenant } = await requireFulfillmentPermission();
  const caps = getCapabilities(selectStorefrontTemplate(tenant?.vertical as VerticalId));

  if (!caps.shipping) {
    return (
      <>
        <PageHeader eyebrow="Settings" title="Shipping" />
        <EmptyState title="Shipping isn't available for your business type" description="Use delivery areas under Fulfillment instead." />
      </>
    );
  }

  const zones = await listShippingZones(tenantId);

  return (
    <>
      <PageHeader
        eyebrow="Settings"
        title="Shipping zones"
        description="Where you ship, what it costs, and how long it takes. Each governorate or area belongs to one active zone."
      />

      <div className="space-y-4 mb-6">
        {zones.length === 0 && (
          <Card className="p-5 text-sm text-muted-foreground">
            No shipping zones yet. Add one below — checkout offers shipping as soon as one is active.
          </Card>
        )}
        {zones.map((z) => (
          <Card key={z.id} className="p-5" data-testid="shipping-zone">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="font-display text-lg font-bold text-ink">
                  {z.nameEn} <span className="text-muted-foreground font-normal" dir="rtl">· {z.nameAr}</span>
                </h2>
                <p className="text-sm text-muted-foreground">{z.areas.join(", ")}</p>
                <p className="mt-1 text-sm">
                  Fee <span className="font-mono">{Number(z.fee).toFixed(2)}</span>
                  {z.freeShippingThreshold != null && (
                    <> · free from <span className="font-mono">{Number(z.freeShippingThreshold).toFixed(2)}</span></>
                  )}
                  {" · "}
                  {z.etaMinDays === z.etaMaxDays ? `${z.etaMaxDays} days` : `${z.etaMinDays}–${z.etaMaxDays} days`}
                  {!z.isActive && <span className="ms-2 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">Inactive</span>}
                </p>
              </div>
              <div className="flex gap-2">
                <ToastForm
                  action={setZoneActiveAction.bind(null, z.id, !z.isActive)}
                  successMessage={z.isActive ? "Zone deactivated" : "Zone activated"}
                >
                  <SubmitButton variant="outline" size="sm">{z.isActive ? "Deactivate" : "Activate"}</SubmitButton>
                </ToastForm>
                <ConfirmActionButton
                  action={deleteZoneAction.bind(null, z.id)}
                  label="Delete"
                  size="sm"
                  variant="ghost"
                  title={`Delete "${z.nameEn}"?`}
                  description="Shoppers in these areas will no longer be able to choose shipping. Past orders keep what they were charged."
                  successMessage="Zone deleted"
                />
              </div>
            </div>
            <details className="mt-3">
              <summary className="cursor-pointer text-sm font-medium text-primary">Edit zone</summary>
              <ToastForm action={updateZoneAction.bind(null, z.id)} successMessage="Zone saved" className="mt-3 space-y-3">
                <ZoneFields zone={z} idPrefix={`zone-${z.id}`} />
                <SubmitButton variant="outline">Save zone</SubmitButton>
              </ToastForm>
            </details>
          </Card>
        ))}
      </div>

      <Card className="p-5 max-w-2xl">
        <h2 className="eyebrow text-primary mb-3">Add a shipping zone</h2>
        <ToastForm action={createZoneAction} successMessage="Zone added" className="space-y-3">
          <ZoneFields idPrefix="new-zone" />
          <SubmitButton><Plus className="size-4" />Add zone</SubmitButton>
        </ToastForm>
      </Card>
    </>
  );
}
