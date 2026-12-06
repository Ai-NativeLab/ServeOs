"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { requireOrdersPermission } from "../../orders-permission";
import { domainErrorValue } from "../../action-errors";
import { transitionStatus, markPaid } from "@/server/ordering/service";
import { headersFingerprint } from "@/server/audit/fingerprint";
import type { OrderStatus } from "@/server/ordering/schema";
import { addOrderNote } from "@/server/ordering/notes";
import { assignOrder } from "@/server/ordering/assignment";

export async function transitionOrderAction(orderId: string, to: OrderStatus, reason?: string) {
  try {
    const { tenantId, user } = await requireOrdersPermission();
    await transitionStatus(tenantId, orderId, to, user.id, reason, { fingerprint: headersFingerprint(await headers()) });
    revalidatePath(`/dashboard/orders/${orderId}`);
    revalidatePath("/dashboard/orders");
  } catch (e) {
    // #165/#187 C5: PaymentNotVerifiedError (and every other domain refusal)
    // must reach the kitchen as a readable message — never as the crash toast.
    return domainErrorValue(e);
  }
}

export async function markPaidAction(orderId: string) {
  try {
    const { tenantId, user } = await requireOrdersPermission();
    await markPaid(tenantId, orderId, user.id, { fingerprint: headersFingerprint(await headers()) });
    revalidatePath(`/dashboard/orders/${orderId}`);
  } catch (e) {
    return domainErrorValue(e);
  }
}

/** G7: a staff-only note. Any role that can manage orders may write one. */
export async function addOrderNoteAction(orderId: string, formData: FormData) {
  try {
    const { tenantId, user, roleKeys } = await requireOrdersPermission();
    const body = formData.get("body");
    await addOrderNote(tenantId, orderId, { body: typeof body === "string" ? body : "" }, {
      actorUserId: user.id, roleKey: roleKeys?.[0] ?? null, fingerprint: headersFingerprint(await headers()),
    });
    revalidatePath(`/dashboard/orders/${orderId}`);
    revalidatePath("/dashboard/orders");
  } catch (e) {
    return domainErrorValue(e);
  }
}

/** G7: assign the order to a staff member; the empty choice unassigns it. */
export async function assignOrderAction(orderId: string, formData: FormData) {
  try {
    const { tenantId, user, roleKeys } = await requireOrdersPermission();
    const raw = formData.get("assignee");
    const assignee = typeof raw === "string" && raw.trim() ? raw.trim() : null;
    await assignOrder(tenantId, orderId, assignee, {
      actorUserId: user.id, roleKey: roleKeys?.[0] ?? null, fingerprint: headersFingerprint(await headers()),
    });
    revalidatePath(`/dashboard/orders/${orderId}`);
    revalidatePath("/dashboard/orders");
  } catch (e) {
    return domainErrorValue(e);
  }
}
