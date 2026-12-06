import { and, eq, isNull } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { notify } from "@/server/notifications/service";
import { whatsappAccounts, type WhatsappAccount } from "./schema";
import { TokenUnavailableError } from "./secrets";
import { WhatsAppSendError } from "./provider";

/**
 * Is this send failure about the NUMBER'S CREDENTIAL rather than the message?
 * Either we cannot produce the token (no stored row, no key that opens it, a
 * ciphertext that fails authentication) or Meta rejected it (401: revoked, or
 * the merchant removed the app). Retrying the message changes nothing; only
 * reconnecting the number does.
 */
export function isCredentialFailure(e: unknown): boolean {
  if (e instanceof TokenUnavailableError) return e.reason !== "not_configured";
  return e instanceof WhatsAppSendError && e.status === 401;
}

/** The deployment itself cannot read ANY token (no encryption key). Not a
 *  number's fault and not fixable by reconnecting, so it must never flag one. */
export function isDeploymentFailure(e: unknown): boolean {
  return e instanceof TokenUnavailableError && e.reason === "not_configured";
}

/**
 * Flags a number as needing to be reconnected, the FIRST time its credential
 * fails: audited, and the owner is alerted once. Later failures find the flag
 * already set and do nothing, so a broken number produces one alert, not one
 * per message. Reconnecting the number (`linkAccount`) clears the flag.
 *
 * The number stays `active` on purpose — it keeps its plan slot and its
 * conversations — but the dashboard shows "needs reconnecting" instead of
 * "connected". Returns whether this call was the one that flagged it.
 */
export async function markNeedsReconnect(
  account: Pick<WhatsappAccount, "id" | "tenantId" | "displayPhoneNumber">, cause: unknown,
): Promise<boolean> {
  const reason = cause instanceof TokenUnavailableError ? `token_${cause.reason}`
    : cause instanceof WhatsAppSendError ? `meta_${cause.status}` : "unknown";

  return withTenant(account.tenantId, async (tx) => {
    const [row] = await tx.update(whatsappAccounts)
      .set({ needsReconnectAt: new Date() })
      .where(and(
        eq(whatsappAccounts.id, account.id), eq(whatsappAccounts.tenantId, account.tenantId),
        isNull(whatsappAccounts.needsReconnectAt),
      ))
      .returning({ id: whatsappAccounts.id });
    if (!row) return false;

    await recordAuditEvent(
      { tenantId: account.tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
      {
        action: "whatsapp.account_needs_reconnect",
        entityType: "whatsapp_account",
        entityId: account.id,
        summary: `WhatsApp number ${account.displayPhoneNumber} needs reconnecting`,
        metadata: { reason },
        actorType: "system",
      },
      tx,
    );
    await notify({ tenantId: account.tenantId }, {
      type: "system_alert", severity: "critical",
      title: "Your WhatsApp number needs reconnecting",
      body: `We can no longer send WhatsApp messages from ${account.displayPhoneNumber}. Customers are not getting replies or order updates from it. Open Settings → WhatsApp and reconnect the number.`,
      entityType: "whatsapp_account", entityId: account.id,
      targets: [{ role: "owner" }], channels: ["in_app"],
    }, tx);
    return true;
  });
}
