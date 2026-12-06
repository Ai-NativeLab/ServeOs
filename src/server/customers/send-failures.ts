import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { raisePlatformAlert } from "@/server/platform/alerts";
import { customerAudit, type RequestOrigin } from "./self-audit";

export type UnsentMessage = "password_reset_email" | "verification_email" | "phone_code";

/**
 * What an operator may be shown about a failed send: the provider's own short
 * status line ("Resend send failed: 500"), with anything address-shaped
 * removed and the length capped. Never the recipient, the link or the code —
 * none of which the providers put in their errors, and this keeps it so.
 */
export function sendFailureCause(error: unknown): string {
  const message = error instanceof Error ? error.message : "unknown error";
  return message.replace(/\S+@\S+/g, "[address]").replace(/\s+/g, " ").trim().slice(0, 120) || "unknown error";
}

/**
 * A message the store owed a customer did not leave. Recorded where each
 * audience will find it: in the store's audit trail (which customer, what
 * kind of message, why), and as ONE platform alert per cause per hour — the
 * provider being down is the platform's problem, not the merchant's. Never
 * throws: reporting a failure must not become a second one.
 */
export async function recordSendFailure(
  tenantId: string,
  failure: { customerId: string; what: UnsentMessage; channel: "email" | "whatsapp"; error: unknown; origin?: RequestOrigin; now?: Date },
): Promise<void> {
  const cause = sendFailureCause(failure.error);
  try {
    await withTenant(tenantId, (tx) => recordAuditEvent(customerAudit(tenantId, failure.origin), {
      action: "customer.message_send_failed",
      entityType: "customer",
      entityId: failure.customerId,
      summary: `A ${failure.what.replace(/_/g, " ")} could not be sent`,
      metadata: { what: failure.what, channel: failure.channel, cause },
      actorType: "system",
    }, tx));
    await raisePlatformAlert({
      key: "customer_message_send_failed", cause: `${failure.channel}: ${cause}`, tenantId,
      metadata: { what: failure.what }, now: failure.now,
    });
  } catch (reportingError) {
    console.error(`[customers] could not record a failed ${failure.what}: ${reportingError instanceof Error ? reportingError.message : "unknown error"}`);
  }
}
