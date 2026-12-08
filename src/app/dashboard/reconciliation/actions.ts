"use server";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { requireDashboardUser } from "@/server/auth/dashboard-context";
import { authorize } from "@/server/rbac/authorize";
import { ROLE_PERMISSIONS, type Permission } from "@/server/rbac/permissions";
import { headersFingerprint } from "@/server/audit/fingerprint";
import { closeRun, resolveException, runDailyClose, type ReconActor } from "@/server/reconciliation";
import { domainErrorValue } from "../action-errors";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Every action re-checks `reconciliation:manage`; the service checks it again from the role's permissions. */
async function actor(): Promise<ReconActor> {
  const { tenantId, user, roleKeys } = await requireDashboardUser();
  authorize(roleKeys, "reconciliation:manage");
  const permissions = [...new Set(roleKeys.flatMap((r) => ROLE_PERMISSIONS[r] ?? []))] as Permission[];
  return { tenantId, userId: user.id, permissions, fingerprint: headersFingerprint(await headers()) };
}

export async function runReconciliationAction(day: string, formData: FormData) {
  const a = await actor();
  if (!DAY_RE.test(day)) return { error: "Pick a day." };
  const reason = formData.get("reason");
  try {
    await runDailyClose(a, day, { correctionReason: typeof reason === "string" ? reason : undefined });
    revalidatePath("/dashboard/reconciliation");
  } catch (e) {
    return domainErrorValue(e);
  }
}

export async function resolveExceptionAction(exceptionId: string, formData: FormData) {
  const a = await actor();
  const note = formData.get("note");
  try {
    await resolveException(a, exceptionId, typeof note === "string" ? note : "");
    revalidatePath("/dashboard/reconciliation");
  } catch (e) {
    return domainErrorValue(e);
  }
}

export async function closeDayAction(runId: string) {
  const a = await actor();
  try {
    await closeRun(a, runId);
    revalidatePath("/dashboard/reconciliation");
  } catch (e) {
    return domainErrorValue(e);
  }
}
