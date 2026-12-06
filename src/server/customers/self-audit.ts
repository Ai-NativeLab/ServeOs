import { emptyFingerprint } from "@/server/audit/fingerprint";
import type { AuditContext } from "@/server/audit/service";

/**
 * The audit context for something a customer did to their own account from
 * the storefront: no staff actor and no device fingerprint. Pair it with
 * `actorType: "customer"` on the event.
 */
export function customerAudit(tenantId: string): AuditContext {
  return { tenantId, actorUserId: null, fingerprint: emptyFingerprint() };
}
