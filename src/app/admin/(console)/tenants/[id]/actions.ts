// src/app/admin/tenants/[id]/actions.ts
"use server";
import { revalidatePath } from "next/cache";
import { requireSuperAdmin } from "@/server/auth/admin-context";
import { activateTenant, cancelSubscription, forceSubscriptionActive, markSubscriptionPaid, suspendTenant } from "@/server/platform";

async function withAdmin(tenantId: string, fn: (adminId: string) => Promise<void>): Promise<void> {
  const admin = await requireSuperAdmin();
  await fn(admin.id);
  revalidatePath(`/admin/tenants/${tenantId}`);
}

export async function cancelSubscriptionAction(tenantId: string) {
  await withAdmin(tenantId, (adminId) => cancelSubscription(tenantId, adminId));
}

/** Active without payment for one month from now (see forceSubscriptionActive). */
export async function forceActiveAction(tenantId: string) {
  await withAdmin(tenantId, (adminId) => forceSubscriptionActive(tenantId, adminId));
}

/** Active without payment until the end of the day the admin picks. */
export async function forceActiveUntilAction(tenantId: string, formData: FormData) {
  const raw = String(formData.get("until") ?? "");
  // A date input posts YYYY-MM-DD; the period runs to the end of that day (UTC).
  const until = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T23:59:59.000Z`) : null;
  if (!until || Number.isNaN(until.getTime())) return { error: "Choose an end date." };
  if (until <= new Date()) return { error: "The end date must be in the future." };
  await withAdmin(tenantId, (adminId) => forceSubscriptionActive(tenantId, adminId, { until }));
}

export async function markPaidAction(tenantId: string) {
  await withAdmin(tenantId, (adminId) => markSubscriptionPaid(tenantId, adminId));
}

export async function suspendTenantAction(tenantId: string) {
  await withAdmin(tenantId, (adminId) => suspendTenant(tenantId, adminId));
}

export async function activateTenantAction(tenantId: string) {
  await withAdmin(tenantId, (adminId) => activateTenant(tenantId, adminId));
}
