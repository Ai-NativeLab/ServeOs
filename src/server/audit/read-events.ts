import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "./service";
import { EXPORTED_ORDER_FIELDS as ORDER_EXPORT_FIELDS } from "@/server/ordering/export";

/**
 * The sensitive reads that qualify today (see the spec's "what qualifies").
 * Each is a one-statement withTenant append — a read has no data write to bind
 * to. Own-data views (a customer's own order) never qualify and are not wired.
 *
 * Forward emissions land with later specs and are enforced by the coverage
 * guardrail (Task 10):
 *   - report.cross_cashier_sales_viewed — Spec 3 sales history / Spec 10 X-Z reports
 *
 * `data.exported` is emitted here for the order export (G7, #227); Spec 10's
 * report exports should reuse `recordOrdersExport`'s shape.
 */

/** A staff/manager/owner opened the financial analytics (revenue, AOV). */
export async function recordFinancialView(tenantId: string, actor: AuditActorInput): Promise<void> {
  await withTenant(tenantId, (tx) => recordAuditEvent(
    { tenantId, actorUserId: actor.actorUserId ?? null, fingerprint: actor.fingerprint },
    { action: "report.financial_viewed", entityType: "report", entityId: "financial",
      summary: "Financial report viewed", metadata: { roleKey: actor.roleKey ?? null }, actorType: actor.actorType ?? "user" },
    tx,
  ));
}

/** A staff/manager/owner opened a customer's order detail (name/phone/address).
 *  Records THAT PII was viewed — the field names, never a second copy of the values. */
export async function recordCustomerPiiView(tenantId: string, orderId: string, actor: AuditActorInput): Promise<void> {
  await withTenant(tenantId, (tx) => recordAuditEvent(
    { tenantId, actorUserId: actor.actorUserId ?? null, fingerprint: actor.fingerprint },
    { action: "customer.pii_viewed", entityType: "customer", entityId: orderId,
      summary: "Customer PII viewed",
      metadata: { fields: ["customerName", "customerPhone", "addressText"], roleKey: actor.roleKey ?? null },
      actorType: actor.actorType ?? "user" },
    tx,
  ));
}

/**
 * A signed-in cashier pulled the branch's POS auth roster: scrypt hashes for
 * every POS-capable user, managers/owners included (accepted risk — see the
 * offline-sync design spec's threat model: any paired device with a signed-in
 * cashier can pull hashes for the whole roster, which is why the endpoint
 * requires requirePosCashier, not just a device token). Records that the bulk
 * credential read happened and which accounts were exposed to which device —
 * exactly what device revocation / password-rotation triage needs — never the
 * hashes themselves.
 */
export async function recordRosterSynced(
  tenantId: string,
  userIds: string[],
  actor: AuditActorInput,
): Promise<void> {
  await withTenant(tenantId, (tx) => recordAuditEvent(
    { tenantId, actorUserId: actor.actorUserId ?? null, fingerprint: actor.fingerprint },
    { action: "auth.roster_synced", entityType: "auth", entityId: "roster",
      summary: `POS auth roster synced (${userIds.length} users)`,
      metadata: { userCount: userIds.length, userIds, roleKey: actor.roleKey ?? null },
      actorType: actor.actorType ?? "user" },
    tx,
  ));
}

/**
 * An owner/manager exported the order list to a file (G7). Unlike the views
 * above this is BULK: names, phones and addresses for up to the row cap leave
 * the system in one click, which is exactly what an audit trail is for.
 *
 * Records which filters shaped the export and which fields it contained — and
 * for the free-text term only THAT there was one: the term is usually a
 * customer's name or phone, and the chain must not keep a copy of either.
 */
export async function recordOrdersExport(
  tenantId: string,
  details: {
    filters: { q?: string } & Record<string, unknown>;
    rowCap: number;
    truncated: boolean;
    fields?: readonly string[];
  },
  actor: AuditActorInput,
): Promise<void> {
  const { q, ...filters } = details.filters;
  await withTenant(tenantId, (tx) => recordAuditEvent(
    { tenantId, actorUserId: actor.actorUserId ?? null, fingerprint: actor.fingerprint },
    { action: "data.exported", entityType: "order", entityId: "orders",
      summary: `Orders exported to CSV${details.truncated ? ` (stopped at the ${details.rowCap}-row cap)` : ""}`,
      metadata: {
        format: "csv", rowCap: details.rowCap, truncated: details.truncated,
        filters: { ...filters, hasSearchTerm: Boolean(q?.trim()) },
        fields: details.fields ?? ORDER_EXPORT_FIELDS,
        roleKey: actor.roleKey ?? null,
      },
      actorType: actor.actorType ?? "user" },
    tx,
  ));
}
