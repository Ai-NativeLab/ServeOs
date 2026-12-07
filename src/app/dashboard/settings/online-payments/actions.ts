"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { requirePaymentGatewayPermission } from "../../payment-gateway-permission";
import { domainErrorValue } from "../../action-errors";
import { headersFingerprint } from "@/server/audit/fingerprint";
import { redirect } from "next/navigation";
import { buildTenantUrl } from "@/lib/urls";
import { connectGateway, testGatewayConnection, disconnectGateway, setPaymentWindow, startPaymentPreview } from "@/server/payments/gateway/config";

const PATH = "/dashboard/settings/online-payments";

/**
 * Owner only (`payments:manage`), re-checked in every action. The form fields
 * holding keys are read here and passed straight to the service; nothing in
 * this file echoes them back, logs them, or returns them.
 */
export async function connectGatewayAction(formData: FormData) {
  try {
    const { tenantId, user } = await requirePaymentGatewayPermission();
    const field = (k: string) => String(formData.get(k) ?? "");
    await connectGateway({ tenantId, userId: user.id, fingerprint: headersFingerprint(await headers()) }, {
      provider: "paymob",
      mode: field("mode") === "live" ? "live" : field("mode") === "test" ? "test" : (field("mode") as never),
      secretKey: field("secretKey"),
      publicKey: field("publicKey"),
      apiKey: field("apiKey"),
      hmacSecret: field("hmacSecret"),
      cardIntegrationId: field("cardIntegrationId"),
      walletIntegrationId: field("walletIntegrationId"),
      paymentWindowMinutes: Number(field("paymentWindowMinutes") || "30"),
    });
    revalidatePath(PATH);
  } catch (e) {
    return domainErrorValue(e);
  }
}

const TEST_FAILURE: Record<string, string> = {
  unauthorized: "Paymob rejected the stored API key. Reconnect with the current keys.",
  unreachable: "Paymob could not be reached. Try again in a moment.",
  unexpected_response: "Paymob answered unexpectedly. Try again.",
  account_changed: "These keys now belong to a different Paymob account than the one connected. Reconnect to switch accounts.",
  credentials_unreadable: "The stored keys can no longer be read. Reconnect to save them again.",
};

export async function testGatewayAction() {
  try {
    const { tenantId, user } = await requirePaymentGatewayPermission();
    const result = await testGatewayConnection({ tenantId, userId: user.id, fingerprint: headersFingerprint(await headers()) });
    revalidatePath(PATH);
    if (!result.ok) return { error: TEST_FAILURE[result.reason ?? ""] ?? "The connection test failed." };
  } catch (e) {
    return domainErrorValue(e);
  }
}

export async function disconnectGatewayAction() {
  try {
    const { tenantId, user } = await requirePaymentGatewayPermission();
    await disconnectGateway({ tenantId, userId: user.id, fingerprint: headersFingerprint(await headers()) });
    revalidatePath(PATH);
  } catch (e) {
    return domainErrorValue(e);
  }
}

export async function setPaymentWindowAction(formData: FormData) {
  try {
    const { tenantId, user } = await requirePaymentGatewayPermission();
    await setPaymentWindow({ tenantId, userId: user.id, fingerprint: headersFingerprint(await headers()) }, Number(formData.get("paymentWindowMinutes")));
    revalidatePath(PATH);
  } catch (e) {
    return domainErrorValue(e);
  }
}

/**
 * #49 review: test mode is never offered to shoppers. The owner previews it
 * through a 30-minute token the storefront turns into a cookie on the store's
 * own host (`/api/payments/preview`).
 */
export async function startPaymentPreviewAction() {
  let target: string;
  try {
    const { tenantId, tenant, user } = await requirePaymentGatewayPermission();
    const token = await startPaymentPreview({ tenantId, userId: user.id, fingerprint: headersFingerprint(await headers()) });
    target = buildTenantUrl(tenant.slug, `/api/payments/preview?token=${encodeURIComponent(token)}`);
  } catch (e) {
    return domainErrorValue(e);
  }
  redirect(target);
}
