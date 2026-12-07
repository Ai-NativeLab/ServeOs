"use server";
import { revalidatePath } from "next/cache";
import { requireLoyaltyPermission } from "../loyalty-permission";
import { updateLoyaltyProgram, adjustLoyaltyBalance } from "@/server/loyalty";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { actionAudit } from "@/server/audit/action-context";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import { domainErrorValue } from "../action-errors";
import { parseAdjustForm, parseLoyaltySettingsForm } from "./form";

async function actor(ctx: DashboardContext) {
  const audit = await actionAudit(ctx);
  return {
    tenantId: ctx.tenantId, actorUserId: ctx.user.id,
    permissions: ctx.roleKeys.flatMap((rk) => ROLE_PERMISSIONS[rk] ?? []),
    fingerprint: audit.fingerprint,
  };
}

/** Programme settings (G13) — `loyalty:manage`, audited by the service. */
export async function updateLoyaltySettingsAction(formData: FormData) {
  const ctx = await requireLoyaltyPermission();
  try {
    await updateLoyaltyProgram(await actor(ctx), parseLoyaltySettingsForm(formData));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/loyalty");
}

/** A goodwill credit or a correction (G13) — `loyalty:manage`, reason required, audited. */
export async function adjustLoyaltyBalanceAction(formData: FormData) {
  const ctx = await requireLoyaltyPermission();
  try {
    await adjustLoyaltyBalance(await actor(ctx), parseAdjustForm(formData));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/loyalty");
}
