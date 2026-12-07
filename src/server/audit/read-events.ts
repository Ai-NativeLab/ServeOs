import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "./service";

/**
 * The sensitive reads that qualify today (see the spec's "what qualifies").
 * Each is a one-statement withTenant append — a read has no data write to bind
 * to. Own-data views (a customer's own order) never qualify and are not wired.
 *
 * Forward emissions land with later specs and are enforced by the coverage
 * guardrail (Task 10):
 *   - report.cross_cashier_sales_viewed — Spec 3 sales history / Spec 10 X-Z reports
 *   - data.exported                     — Spec 10 export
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
 * A staff member opened one customer's detail page (R7): contact details and
 * the full order history in one place. Same action as the order-detail read,
 * told apart by `metadata.view`. A registered customer is recorded by their
 * id; a guest — who has no row — by the order the page was opened from. The
 * phone number that groups a guest's orders is never written here.
 */
export async function recordCustomerProfileView(
  tenantId: string,
  subject: { kind: "registered" | "guest"; ref: string },
  actor: AuditActorInput,
): Promise<void> {
  const registered = subject.kind === "registered";
  await withTenant(tenantId, (tx) => recordAuditEvent(
    { tenantId, actorUserId: actor.actorUserId ?? null, fingerprint: actor.fingerprint },
    { action: "customer.pii_viewed", entityType: registered ? "customer" : "order", entityId: subject.ref,
      summary: registered ? "Customer profile and order history viewed" : "Guest customer order history viewed",
      metadata: {
        view: "customer_detail", kind: subject.kind,
        fields: registered ? ["name", "phone", "email", "addressText", "orderHistory"] : ["name", "phone", "orderHistory"],
        roleKey: actor.roleKey ?? null,
      },
      actorType: actor.actorType ?? "user" },
    tx,
  ));
}

/**
 * A staff member opened a page of the customer directory (R7) — names, phones
 * and emails of many people at once. Records which page, how many rows were
 * shown and WHETHER a search was run; never the search text, which is usually
 * somebody's phone number or name.
 */
export async function recordCustomerDirectoryView(
  tenantId: string,
  view: { page: number; searched: boolean; shown: number },
  actor: AuditActorInput,
): Promise<void> {
  await withTenant(tenantId, (tx) => recordAuditEvent(
    { tenantId, actorUserId: actor.actorUserId ?? null, fingerprint: actor.fingerprint },
    { action: "customer.directory_viewed", entityType: "customer", entityId: "directory",
      summary: view.searched ? "Customer directory searched" : "Customer directory viewed",
      metadata: { page: view.page, searched: view.searched, shown: view.shown, fields: ["name", "phone", "email"], roleKey: actor.roleKey ?? null },
      actorType: actor.actorType ?? "user" },
    tx,
  ));
}

/**
 * A staff member opened a page of the missed-orders list (G5 review): names,
 * phones and carts of people who are not yet customers. Like the customer
 * directory: which page, how many rows, WHETHER a search ran — never its text.
 */
export async function recordMissedOrdersListView(
  tenantId: string,
  view: { page: number; searched: boolean; shown: number },
  actor: AuditActorInput,
): Promise<void> {
  await withTenant(tenantId, (tx) => recordAuditEvent(
    { tenantId, actorUserId: actor.actorUserId ?? null, fingerprint: actor.fingerprint },
    { action: "missed_order.list_viewed", entityType: "missed_order", entityId: "list",
      summary: view.searched ? "Missed orders searched" : "Missed orders viewed",
      metadata: { page: view.page, searched: view.searched, shown: view.shown, fields: ["name", "phone", "cart"], roleKey: actor.roleKey ?? null },
      actorType: actor.actorType ?? "user" },
    tx,
  ));
}

/** A staff member opened one missed order: the shopper's details, answers and cart. Fields, never values. */
export async function recordMissedOrderView(tenantId: string, missedOrderId: string, actor: AuditActorInput): Promise<void> {
  await withTenant(tenantId, (tx) => recordAuditEvent(
    { tenantId, actorUserId: actor.actorUserId ?? null, fingerprint: actor.fingerprint },
    { action: "missed_order.viewed", entityType: "missed_order", entityId: missedOrderId,
      summary: "Missed order details viewed",
      metadata: { fields: ["name", "phone", "address", "answers", "cart"], roleKey: actor.roleKey ?? null },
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
