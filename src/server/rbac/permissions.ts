export const PERMISSIONS = [
  "tenant:manage",
  "staff:invite",
  "plan:view",
  "plan:change",
  "billing:manage",
  "platform:approve_tenant",
  "platform:suspend_tenant",
  "platform:view_revenue",
  "menu:manage",
  "orders:manage",
  "fulfillment:manage",
  "payments:confirm",
  "pos:sell",
  "pos:discount",
  "pos:void",
  "pos:refund",
  "audit:view",
  "reconciliation:manage",
  "reports:view",
  "reports:financial",
  "customers:manage",
  "rx:review",
  "inventory:view",
  "inventory:manage",
  "inventory:count",
  "purchasing:manage",
  "suppliers:manage",
  /**
   * ETA fiscal setup (Spec 11) — the config dashboard, the device credential
   * rows, and the resubmission trigger. OWNER ONLY, deliberately narrower than
   * every other administrative permission: this surface names the taxpayer
   * (RIN), points at the credential secrets, and fixes the branch identity that
   * every legal receipt is issued under. Submitting a document needs no
   * permission at all — that is a system action performed by the worker (F8).
   */
  "fiscal:manage",
  /**
   * Courier accounts (S6): connect, test and disconnect Bosta / J&T with the
   * merchant's own credentials. OWNER ONLY, like fiscal:manage — the credentials
   * create shipments that collect the merchant's cash. Sending an order to a
   * connected courier needs only orders:manage.
   */
  "couriers:manage",
] as const;

export type Permission = (typeof PERMISSIONS)[number];
export type RoleKey = "owner" | "manager" | "staff" | "pharmacist" | "super_admin";

export const ROLE_PERMISSIONS: Record<RoleKey, Permission[]> = {
  owner: ["tenant:manage", "staff:invite", "plan:view", "plan:change", "billing:manage", "menu:manage", "orders:manage", "fulfillment:manage", "payments:confirm", "pos:sell", "pos:discount", "pos:void", "pos:refund", "audit:view", "reconciliation:manage", "reports:view", "reports:financial", "customers:manage", "rx:review", "inventory:view", "inventory:manage", "inventory:count", "purchasing:manage", "suppliers:manage", "fiscal:manage", "couriers:manage"],
  manager: ["staff:invite", "plan:view", "menu:manage", "orders:manage", "fulfillment:manage", "payments:confirm", "pos:sell", "pos:discount", "pos:void", "pos:refund", "audit:view", "reconciliation:manage", "reports:view", "reports:financial", "customers:manage", "inventory:view", "inventory:manage", "inventory:count", "purchasing:manage", "suppliers:manage"],
  staff: ["plan:view", "orders:manage", "pos:sell", "inventory:view", "inventory:count"],
  // A licensed reviewer: the shop floor plus rx:review, and nothing
  // administrative — the compliance trail names a pharmacist, not "a manager".
  pharmacist: ["plan:view", "orders:manage", "fulfillment:manage", "pos:sell", "rx:review"],
  super_admin: ["platform:approve_tenant", "platform:suspend_tenant", "platform:view_revenue"],
};
