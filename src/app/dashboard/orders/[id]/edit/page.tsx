import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireOrderEditPermission } from "../../../orders-permission";
import { getOrder } from "@/server/ordering/service";
import { getOrderEditability, isAnythingEditable } from "@/server/ordering/edit";
import { OrderNotEditableError } from "@/server/ordering/errors";
import { getPublishedMenu } from "@/server/catalog/service";
import { listDeliveryAreas } from "@/server/branches/service";
import { recordCustomerPiiView } from "@/server/audit/read-events";
import { actionAudit } from "@/server/audit/action-context";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Card } from "@/components/ui/card";
import { EditOrderForm, type AddableProduct } from "./EditOrderForm";

export default async function EditOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireOrderEditPermission();
  const { tenantId } = ctx;
  const order = await getOrder(tenantId, id);
  const can = await getOrderEditability(tenantId, id);
  // The form shows the customer's address — the same PII the detail page logs.
  await recordCustomerPiiView(tenantId, id, await actionAudit(ctx));

  const why = (v: typeof can.content) => (v.allowed ? null : new OrderNotEditableError(v.reason).messageFor("en"));
  const nothingEditable = !isAnythingEditable(can);

  // Only what the edit screen can actually add: dimensional (cut-to-size)
  // products need dimensions and prescription-only products need a script,
  // neither of which this form collects. The service refuses both as well.
  const products: AddableProduct[] = can.items.allowed
    ? (await getPublishedMenu(tenantId, order.branchId)).categories.flatMap((c) =>
        c.products
          .filter((p) => !p.unitOfMeasure && !p.requiresPrescription)
          .map((p) => ({
            id: p.id, name: p.nameEn, category: c.nameEn, price: p.effectivePrice,
            variants: p.variants.map((v) => ({ id: v.id, name: v.nameEn, price: v.price })),
            modifierGroups: p.modifierGroups.map((g) => ({
              id: g.id, name: g.nameEn, required: g.required, min: g.minSelections, max: g.maxSelections,
              options: g.options.map((o) => ({ id: o.id, name: o.nameEn, priceDelta: Number(o.priceDelta) })),
            })),
          })))
    : [];
  const areas = can.content.allowed
    ? (await listDeliveryAreas(tenantId, order.branchId)).filter((a) => a.isActive)
        .map((a) => ({ id: a.id, name: a.nameEn, fee: Number(a.deliveryFee) }))
    : [];

  return (
    <>
      <Link href={`/dashboard/orders/${id}`} className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4">
        <ArrowLeft className="size-4" strokeWidth={1.5} /> Order #{order.orderNumber}
      </Link>
      <PageHeader eyebrow="Edit order" title={`#${order.orderNumber}`} action={<StatusBadge status={order.status} />} />

      {nothingEditable ? (
        <Card className="p-5 text-sm text-muted-foreground">
          <p className="font-medium text-ink mb-1">This order can no longer be edited.</p>
          <p>{why(can.details)}</p>
        </Card>
      ) : (
        <EditOrderForm
          key={order.updatedAt.toISOString()}
          orderId={id}
          version={order.updatedAt.toISOString()}
          items={order.items.map((i) => ({
            id: i.id,
            name: [i.nameEn, i.variantNameEn, ...i.selectedModifiers.map((m) => m.optionNameEn)].filter(Boolean).join(" · "),
            quantity: i.quantity, lineTotal: Number(i.lineTotal),
          }))}
          current={{
            fulfillmentType: order.fulfillmentType, areaId: order.deliveryAreaId,
            areaName: order.deliveryAreaNameSnapshot, deliveryFee: Number(order.deliveryFee),
            addressText: order.deliveryAddressText ?? "", notes: order.notes ?? "", total: Number(order.total),
          }}
          products={products}
          areas={areas}
          locks={{
            items: why(can.items), content: why(can.content), details: why(can.details),
            totalLocked: can.totalLocked, paymentUnverified: order.paymentStatus === "pending_verification",
          }}
        />
      )}
    </>
  );
}
