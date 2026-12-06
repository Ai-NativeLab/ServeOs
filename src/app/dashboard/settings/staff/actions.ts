"use server";
import { revalidatePath } from "next/cache";
import { requireStaffPermission } from "../staff-permission";
import { createStaff, setStaffRole, deactivateStaff, type StaffRoleKey } from "@/server/auth/staff";
import { actionAudit } from "@/server/audit/action-context";
import { domainErrorValue } from "../../action-errors";

export async function createStaffAction(formData: FormData) {
  const ctx = await requireStaffPermission();
  const roleKey: StaffRoleKey = formData.get("roleKey") === "manager" ? "manager" : "staff";
  try {
    await createStaff(ctx.tenantId, {
      name: String(formData.get("name") || "").trim(),
      email: String(formData.get("email") || "").trim() || undefined,
      phone: String(formData.get("phone") || "").trim() || undefined,
      password: String(formData.get("password") || ""),
      roleKey,
    }, await actionAudit(ctx));
  } catch (e) {
    // The plan's staff limit (and a taken email) are operator feedback: return
    // them so the form's toast can show the message.
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/settings/staff");
}

export async function setStaffRoleAction(userId: string, roleKey: StaffRoleKey) {
  const ctx = await requireStaffPermission();
  await setStaffRole(ctx.tenantId, userId, roleKey, await actionAudit(ctx));
  revalidatePath("/dashboard/settings/staff");
}

export async function deactivateStaffAction(userId: string) {
  const ctx = await requireStaffPermission();
  await deactivateStaff(ctx.tenantId, userId, await actionAudit(ctx));
  revalidatePath("/dashboard/settings/staff");
}
