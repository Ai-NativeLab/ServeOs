"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { requirePaymentGatewayPermission } from "../../payment-gateway-permission";
import { domainErrorValue } from "../../action-errors";
import { headersFingerprint } from "@/server/audit/fingerprint";
import { saveDepositPolicy, savePaymentMethodRule, removePaymentMethodRule } from "@/server/payments/deposits";

const PATH = "/dashboard/settings/deposits";

/** Owner only (`payments:manage`), re-checked here; the service validates and audits. */
export async function saveDepositPolicyAction(formData: FormData) {
  try {
    const { tenantId, user } = await requirePaymentGatewayPermission();
    const percentRaw = String(formData.get("percent") ?? "").trim();
    await saveDepositPolicy({ tenantId, userId: user.id, fingerprint: headersFingerprint(await headers()) }, {
      enabled: formData.get("enabled") === "on",
      percent: percentRaw === "" ? NaN : Number(percentRaw),
      minOrderTotal: String(formData.get("minOrderTotal") ?? ""),
      appliesToPickup: formData.get("appliesToPickup") === "on",
      appliesToDelivery: formData.get("appliesToDelivery") === "on",
    });
    revalidatePath(PATH);
  } catch (e) {
    return domainErrorValue(e);
  }
}

export async function savePaymentMethodRuleAction(formData: FormData) {
  try {
    const { tenantId, user } = await requirePaymentGatewayPermission();
    await savePaymentMethodRule({ tenantId, userId: user.id, fingerprint: headersFingerprint(await headers()) }, {
      method: String(formData.get("method") ?? ""),
      kind: String(formData.get("kind") ?? ""),
      valueType: String(formData.get("valueType") ?? ""),
      value: String(formData.get("value") ?? ""),
    });
    revalidatePath(PATH);
  } catch (e) {
    return domainErrorValue(e);
  }
}

export async function removePaymentMethodRuleAction(method: string) {
  try {
    const { tenantId, user } = await requirePaymentGatewayPermission();
    await removePaymentMethodRule({ tenantId, userId: user.id, fingerprint: headersFingerprint(await headers()) }, method);
    revalidatePath(PATH);
  } catch (e) {
    return domainErrorValue(e);
  }
}
