"use server";
import { revalidatePath } from "next/cache";
import { requireCouriersPermission } from "../couriers-permission";
import { connectCourier, testCourierAccount, disconnectCourier, rotateCourierWebhook } from "@/server/shipping/couriers";
import { isCourierCode } from "@/server/shipping/couriers/types";
import { actionAudit } from "@/server/audit/action-context";
import { domainErrorValue } from "@/app/dashboard/action-errors";

// Every action re-checks couriers:manage (owner only). Credentials go straight
// from the form to the service, which encrypts them; nothing here logs or
// echoes them, and errors are the service's credential-free messages.

const PATH = "/dashboard/settings/couriers";

export async function connectCourierAction(courier: string, formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireCouriersPermission();
  if (!isCourierCode(courier)) return { error: "Unknown courier" };
  const fields: Record<string, unknown> = {};
  for (const [k, v] of formData.entries()) if (typeof v === "string") fields[k] = v;
  try {
    await connectCourier(ctx.tenantId, {
      courier, environment: fields.environment === "sandbox" ? "sandbox" : "production", fields,
    }, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(PATH);
}

export async function testCourierAction(courier: string): Promise<void | { error: string }> {
  const ctx = await requireCouriersPermission();
  if (!isCourierCode(courier)) return { error: "Unknown courier" };
  try {
    const res = await testCourierAccount(ctx.tenantId, courier, await actionAudit(ctx));
    revalidatePath(PATH);
    if (!res.ok) return { error: res.message ?? "The courier refused the connection test" };
  } catch (e) {
    return domainErrorValue(e);
  }
}

export async function disconnectCourierAction(courier: string): Promise<void | { error: string }> {
  const ctx = await requireCouriersPermission();
  if (!isCourierCode(courier)) return { error: "Unknown courier" };
  try {
    await disconnectCourier(ctx.tenantId, courier, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(PATH);
}

/** Owner only: a new webhook URL and token; the old ones stop working at once (S6 review item 10). */
export async function rotateCourierWebhookAction(courier: string): Promise<void | { error: string }> {
  const ctx = await requireCouriersPermission();
  if (!isCourierCode(courier)) return { error: "Unknown courier" };
  try {
    await rotateCourierWebhook(ctx.tenantId, courier, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(PATH);
}
