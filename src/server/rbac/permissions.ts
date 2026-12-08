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
   * Advertising and analytics tags (G1, #223) — pixel ids and the Meta / TikTok
   * server tokens. OWNER ONLY, for fiscal's reason: a token can redirect every
   * purchase, with hashed contact details, to an ad account the owner does not
   * control.
   */
  "tracking:manage",
  /**
   * Product catalog feeds for Meta, Google and TikTok (S8, #240) — switch a
   * feed on, copy or rotate its URL, refresh it. Owner and manager: they run
   * the catalog, and a feed exposes nothing the storefront does not show.
   */
  "feeds:manage",
] as const;

export type Permission = (typeof PERMISSIONS)[number];
export type RoleKey = "owner" | "manager" | "staff" | "pharmacist" | "super_admin";

export const ROLE_PERMISSIONS: Record<RoleKey, Permission[]> = {
  owner: ["tenant:manage", "staff:invite", "plan:view", "plan:change", "billing:manage", "menu:manage", "orders:manage", "fulfillment:manage", "payments:confirm", "pos:sell", "pos:discount", "pos:void", "pos:refund", "audit:view", "reconciliation:manage", "reports:view", "reports:financial", "customers:manage", "rx:review", "inventory:view", "inventory:manage", "inventory:count", "purchasing:manage", "suppliers:manage", "fiscal:manage", "tracking:manage", "feeds:manage"],
  manager: ["staff:invite", "plan:view", "menu:manage", "orders:manage", "fulfillment:manage", "payments:confirm", "pos:sell", "pos:discount", "pos:void", "pos:refund", "audit:view", "reconciliation:manage", "reports:view", "reports:financial", "customers:manage", "inventory:view", "inventory:manage", "inventory:count", "purchasing:manage", "suppliers:manage", "feeds:manage"],
  staff: ["plan:view", "orders:manage", "pos:sell", "inventory:view", "inventory:count"],
  // A licensed reviewer: the shop floor plus rx:review, and nothing
  // administrative — the compliance trail names a pharmacist, not "a manager".
  pharmacist: ["plan:view", "orders:manage", "fulfillment:manage", "pos:sell", "rx:review"],
  super_admin: ["platform:approve_tenant", "platform:suspend_tenant", "platform:view_revenue"],
};
