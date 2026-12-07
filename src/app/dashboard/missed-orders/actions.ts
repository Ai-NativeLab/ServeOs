"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireCustomersPermission } from "../customers-permission";
import { convertMissedOrder, dismissMissedOrder, createRestoreLinkToken } from "@/server/missed-orders";
import { getTenantById } from "@/server/tenancy";
import { buildTenantUrl } from "@/lib/urls";
import { actionAudit } from "@/server/audit/action-context";
import { DomainError } from "@/shared/errors";

const LIST = "/dashboard/missed-orders";

/** Convert (spec §3): the merchant's adjustments, then placeOrder. A refusal comes back as a message. */
export async function convertMissedOrderAction(id: string, formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireCustomersPermission();
  const quantities: number[] = [];
  for (const [k, v] of formData.entries()) {
    const m = /^qty-(\d+)$/.exec(k);
    if (m) quantities[Number(m[1])] = Number(v);
  }
  let orderId: string;
  try {
    const placed = await convertMissedOrder(ctx.tenantId, id, {
      quantities,
      fulfillmentType: formData.get("fulfillmentType") === "delivery" ? "delivery" : "pickup",
      areaId: formData.get("areaId") ? String(formData.get("areaId")) : null,
      addressText: formData.get("addressText") ? String(formData.get("addressText")) : null,
      customerName: String(formData.get("customerName") ?? ""),
      notes: formData.get("notes") ? String(formData.get("notes")) : null,
    }, await actionAudit(ctx));
    orderId = placed.orderId;
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
  revalidatePath(LIST);
  redirect(`/dashboard/orders/${orderId}`);
}

export async function dismissMissedOrderAction(id: string): Promise<void | { error: string }> {
  const ctx = await requireCustomersPermission();
  try {
    await dismissMissedOrder(ctx.tenantId, id, await actionAudit(ctx));
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
  revalidatePath(LIST);
  redirect(LIST);
}

/** A link that refills the shopper's cart on the storefront, to send by hand. */
export async function restoreLinkAction(id: string): Promise<{ url: string } | { error: string }> {
  const ctx = await requireCustomersPermission();
  try {
    const token = await createRestoreLinkToken(ctx.tenantId, id, await actionAudit(ctx));
    const tenant = await getTenantById(ctx.tenantId);
    return { url: buildTenantUrl(tenant?.slug ?? "", `/checkout/restore?t=${encodeURIComponent(token)}`) };
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}
