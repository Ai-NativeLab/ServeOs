/**
 * Public API v1 scopes. A write scope does NOT imply its read scope — a key
 * asks for both. `orders:write` is status changes only (spec §3).
 */
export const API_SCOPES = [
  "products:read",
  "products:write",
  "orders:read",
  "orders:write",
  "customers:read",
  "delivery_areas:read",
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

export const SCOPE_DESCRIPTIONS: Record<ApiScope, string> = {
  "products:read": "Read products and categories",
  "products:write": "Create and update products and categories",
  "orders:read": "Read orders (includes customer contact details)",
  "orders:write": "Change order status",
  "customers:read": "Read customer accounts (personal data)",
  "delivery_areas:read": "Read delivery areas",
};

export function isApiScope(s: string): s is ApiScope {
  return (API_SCOPES as readonly string[]).includes(s);
}
