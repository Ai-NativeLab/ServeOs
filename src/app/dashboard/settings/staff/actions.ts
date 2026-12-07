"use server";
import { revalidatePath } from "next/cache";
import { requireStaffPermission } from "../staff-permission";
import { createStaff, setStaffRole, deactivateStaff, parseStaffRoleKey, type StaffActor } from "@/server/auth/staff";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import { actionAudit } from "@/server/audit/action-context";
import { domainErrorValue } from "../../action-errors";

/**
 * Who is acting, for the service's "grant only what you hold" rule. Taken from
 * the session the permission gate just checked, never from the form.
 */
const staffActor = (ctx: DashboardContext): StaffActor => ({ userId: ctx.user.id, roleKeys: ctx.roleKeys });

export async function createStaffAction(formData: FormData) {
  const ctx = await requireStaffPermission();
  try {
    await createStaff(ctx.tenantId, {
      name: String(formData.get("name") || "").trim(),
      email: String(formData.get("email") || "").trim() || undefined,
      phone: String(formData.get("phone") || "").trim() || undefined,
      password: String(formData.get("password") || ""),
      // Inside the try: an unrecognised role is refused, and that refusal is
      // operator feedback like any other.
      roleKey: parseStaffRoleKey(formData.get("roleKey")),
    }, await actionAudit(ctx), staffActor(ctx));
  } catch (e) {
    // Returned, not thrown: a role this vertical cannot hold, one the signed-in
    // user may not grant, or a contact already in use, is operator feedback the
    // toast should be able to show.
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/settings/staff");
}

/** The role form posts `roleKey`; the staff member is bound on the server render. */
export async function setStaffRoleAction(userId: string, formData: FormData) {
  const ctx = await requireStaffPermission();
  try {
    await setStaffRole(
      ctx.tenantId, userId, parseStaffRoleKey(formData.get("roleKey")), await actionAudit(ctx), staffActor(ctx),
    );
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/settings/staff");
}

export async function deactivateStaffAction(userId: string) {
  const ctx = await requireStaffPermission();
  await deactivateStaff(ctx.tenantId, userId, await actionAudit(ctx));
  revalidatePath("/dashboard/settings/staff");
}
