import { emptyFingerprint } from "@/server/audit/fingerprint";
import type { AuditContext } from "@/server/audit/service";

/** Where a storefront request came from, as far as the proxy told us. */
export type RequestOrigin = { ip: string | null; userAgent?: string | null };

/**
 * The audit context for something a customer did to their own account from
 * the storefront: no staff actor, and the same fingerprint a staff action
 * carries — client address and user agent — when the request supplied them.
 * Pair it with `actorType: "customer"` on the event.
 */
export function customerAudit(tenantId: string, origin?: RequestOrigin): AuditContext {
  return {
    tenantId,
    actorUserId: null,
    fingerprint: { ...emptyFingerprint(), ip: origin?.ip ?? null, userAgent: origin?.userAgent ?? null },
  };
}
