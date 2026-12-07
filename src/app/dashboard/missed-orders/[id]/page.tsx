import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireCustomersPermission } from "../../customers-permission";
import { getMissedOrder } from "@/server/missed-orders";
import { listDeliveryAreas } from "@/server/branches/service";
import { getTenantById } from "@/server/tenancy";
import { formatDayTime } from "@/lib/datetime";
import { recordMissedOrderView } from "@/server/audit/read-events";
import { actionAudit } from "@/server/audit/action-context";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { convertMissedOrderAction, dismissMissedOrderAction, restoreLinkAction } from "../actions";
import { RestoreLinkButton } from "./RestoreLinkButton";

const selectCls = "h-9 rounded-md border border-input bg-transparent px-3 text-sm";

/** Review a missed order and convert it (G5, #228): adjust, then place through placeOrder. */
export default async function MissedOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireCustomersPermission();
  const [m, tenant] = await Promise.all([getMissedOrder(ctx.tenantId, id), getTenantById(ctx.tenantId)]);
  // The shopper's details, answers and cart on one screen: a sensitive read.
  await recordMissedOrderView(ctx.tenantId, m.id, await actionAudit(ctx));
  const areas = m.branchId ? (await listDeliveryAreas(ctx.tenantId, m.branchId)).filter((a) => a.isActive) : [];
  const actionable = m.status === "open" || m.status === "followed_up";
  const fv = m.formValues;

  return (
    <>
      <Link href="/dashboard/missed-orders" className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" strokeWidth={1.5} /> Missed orders
      </Link>
      <PageHeader
        eyebrow="Missed order"
        title={m.customerName || m.phone || "Converted missed order"}
        description={`Captured ${formatDayTime(m.createdAt, tenant?.timezone ?? "Africa/Cairo")} · ${m.reason}${m.reasonDetail ? ` (${m.reasonDetail})` : ""} · ${m.status}`}
      />

      {m.status === "converted" && m.convertedOrderId && (
        <Card className="mb-4 p-4 text-sm">Converted — <Link className="underline" href={`/dashboard/orders/${m.convertedOrderId}`}>open the order</Link>.</Card>
      )}

      <Card className="mb-4 max-w-2xl p-5">
        <ToastForm action={convertMissedOrderAction.bind(null, m.id)} successMessage="Order placed" className="grid gap-4">
          <div className="grid gap-1.5">
            <h2 className="eyebrow text-primary">Cart — set a quantity to 0 to remove a line</h2>
            {m.cart.map((l, i) => (
              <div key={i} className="flex items-center justify-between gap-3 text-sm">
                <span>{l.nameEn || l.nameAr}<span className="ms-2 font-mono text-xs text-muted-foreground">{l.unitPrice.toFixed(2)} each when captured</span></span>
                <Input name={`qty-${i}`} type="number" min={0} max={999} defaultValue={l.quantity} aria-label={`Quantity of ${l.nameEn}`} className="h-8 w-20" disabled={!actionable} />
              </div>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="mo-name">Name</Label>
              <Input id="mo-name" name="customerName" defaultValue={m.customerName ?? ""} required disabled={!actionable} />
            </div>
            <div className="grid gap-1.5">
              <Label>Phone</Label>
              <div className="font-mono text-sm" dir="ltr">{m.phone ?? "—"}</div>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="mo-fulfillment">Fulfilment</Label>
              <select id="mo-fulfillment" name="fulfillmentType" defaultValue={fv.fulfillmentType ?? "pickup"} className={selectCls} disabled={!actionable}>
                <option value="pickup">Pickup</option>
                <option value="delivery">Delivery</option>
              </select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="mo-area">Delivery area</Label>
              <select id="mo-area" name="areaId" defaultValue={fv.areaId ?? ""} className={selectCls} disabled={!actionable}>
                <option value="">—</option>
                {areas.map((a) => <option key={a.id} value={a.id}>{a.nameEn} · fee {Number(a.deliveryFee).toFixed(2)}</option>)}
              </select>
            </div>
            <div className="grid gap-1.5 sm:col-span-2">
              <Label htmlFor="mo-address">Address</Label>
              <Input id="mo-address" name="addressText" defaultValue={fv.addressText ?? ""} disabled={!actionable} />
            </div>
            <div className="grid gap-1.5 sm:col-span-2">
              <Label htmlFor="mo-notes">Notes</Label>
              <Input id="mo-notes" name="notes" defaultValue={fv.notes ?? ""} disabled={!actionable} />
            </div>
          </div>
          {(fv.answers ?? []).length > 0 && (
            <dl className="grid gap-1 text-sm">
              {(fv.answers ?? []).map((a) => (
                <div key={a.key} className="flex justify-between gap-3"><dt className="text-muted-foreground">{a.labelEn}</dt><dd dir="auto">{a.value}</dd></div>
              ))}
            </dl>
          )}
          <p className="text-xs text-muted-foreground">
            Prices, stock, the delivery fee and automatic offers are worked out again when you confirm, exactly as for a shopper. The shopper&rsquo;s payment method is kept when your store still accepts it and they gave a transfer reference, otherwise it is cash on delivery; a signed-in shopper&rsquo;s account is attached while it is active. A coupon the shopper tried is not re-applied. Once converted, the shopper&rsquo;s details and cart are deleted from this record.
          </p>
          {actionable && <div><SubmitButton>Convert to order</SubmitButton></div>}
        </ToastForm>
      </Card>

      {actionable && (
        <div className="flex flex-wrap gap-3">
          <RestoreLinkButton action={restoreLinkAction.bind(null, m.id)} />
          <ConfirmActionButton
            action={dismissMissedOrderAction.bind(null, m.id)}
            label="Dismiss"
            title="Dismiss this missed order?"
            description="It leaves the open list. It is still deleted 30 days after capture."
            successMessage="Dismissed"
          />
        </div>
      )}
    </>
  );
}
