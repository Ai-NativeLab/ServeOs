"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireIntegrationsPermission } from "../../integrations-permission";
import {
  createWebhookEndpoint, deleteWebhookEndpoint, setWebhookEndpointEnabled, setWebhookEndpointContact, sendTestEvent, retryDelivery,
  deliveryErrorLabel,
} from "@/server/webhooks/endpoints";
import { httpsTransport } from "@/server/webhooks/transport";
import { actionAudit } from "@/server/audit/action-context";
import { DomainError } from "@/shared/errors";

const PATH = "/dashboard/settings/webhooks";
export type CreatedEndpoint = { secret: string; url: string } | { error: string } | undefined;
export type DeliveryOutcome = { ok: boolean; message: string };

export async function createWebhookEndpointAction(formData: FormData): Promise<CreatedEndpoint> {
  const ctx = await requireIntegrationsPermission();
  try {
    const { endpoint, secret } = await createWebhookEndpoint(ctx.tenantId, {
      url: String(formData.get("url") ?? ""),
      description: String(formData.get("description") ?? "") || null,
      events: formData.getAll("events").map(String),
      includeCustomerContact: formData.get("includeCustomerContact") === "on",
      personalDataAcknowledged: formData.get("personalDataAcknowledged") === "on",
    }, await actionAudit(ctx));
    revalidatePath(PATH);
    return { secret, url: endpoint.url };
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}

export async function setEndpointEnabledAction(id: string, enabled: boolean): Promise<void> {
  const ctx = await requireIntegrationsPermission();
  await setWebhookEndpointEnabled(ctx.tenantId, id, enabled, await actionAudit(ctx));
  revalidatePath(`${PATH}/${id}`);
}

/** Turning contact fields ON is confirmed in a dialog that lists them: that confirmation is the acknowledgement. */
export async function setEndpointContactAction(id: string, include: boolean): Promise<void> {
  const ctx = await requireIntegrationsPermission();
  await setWebhookEndpointContact(ctx.tenantId, id, include, await actionAudit(ctx), { personalDataAcknowledged: include });
  revalidatePath(`${PATH}/${id}`);
}

export async function deleteEndpointAction(id: string): Promise<void> {
  const ctx = await requireIntegrationsPermission();
  await deleteWebhookEndpoint(ctx.tenantId, id, await actionAudit(ctx));
  revalidatePath(PATH);
  redirect(PATH);
}

function outcome(r: { statusCode: number | null; error: string | null }): DeliveryOutcome {
  const ok = r.statusCode !== null && r.statusCode >= 200 && r.statusCode < 300;
  return { ok, message: r.statusCode !== null ? `Receiver answered HTTP ${r.statusCode}` : `No response: ${deliveryErrorLabel(r.error)}` };
}

export async function sendTestEventAction(id: string): Promise<DeliveryOutcome> {
  const ctx = await requireIntegrationsPermission();
  try {
    const r = await sendTestEvent(ctx.tenantId, id, await actionAudit(ctx), httpsTransport);
    revalidatePath(`${PATH}/${id}`);
    return outcome(r);
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, message: e.messageFor("en") };
    throw e;
  }
}

export async function retryDeliveryAction(endpointId: string, deliveryId: string): Promise<DeliveryOutcome> {
  const ctx = await requireIntegrationsPermission();
  try {
    const r = await retryDelivery(ctx.tenantId, deliveryId, await actionAudit(ctx), httpsTransport);
    revalidatePath(`${PATH}/${endpointId}`);
    return outcome(r);
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, message: e.messageFor("en") };
    throw e;
  }
}
