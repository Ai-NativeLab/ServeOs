import type { RoleKey, Permission } from "@/server/rbac/permissions";
import { can } from "@/server/rbac/authorize";
import type { VerticalCapabilities } from "@/server/verticals";

/** `capability`: shown only when the tenant's vertical has it (S1: Shipping). */
export type SettingsTab = { label: string; href: string; permission: Permission; capability?: keyof VerticalCapabilities };

export const SETTINGS_TABS: SettingsTab[] = [
  { label: "Business Profile", href: "/dashboard/settings/profile", permission: "tenant:manage" },
  { label: "WhatsApp", href: "/dashboard/settings/whatsapp", permission: "fulfillment:manage" },
  { label: "Fulfillment", href: "/dashboard/settings/fulfillment", permission: "fulfillment:manage" },
  { label: "Shipping", href: "/dashboard/settings/shipping", permission: "fulfillment:manage", capability: "shipping" },
  { label: "Couriers", href: "/dashboard/settings/couriers", permission: "couriers:manage", capability: "shipping" },
  { label: "Taxes", href: "/dashboard/settings/taxes", permission: "fulfillment:manage" },
  { label: "Payments", href: "/dashboard/settings/payment-methods", permission: "fulfillment:manage" },
  { label: "Staff", href: "/dashboard/settings/staff", permission: "staff:invite" },
  { label: "Billing", href: "/dashboard/settings/billing", permission: "billing:manage" },
  { label: "POS devices", href: "/dashboard/settings/pos-devices", permission: "tenant:manage" },
];

export function visibleSettingsTabs(roleKeys: RoleKey[], caps?: VerticalCapabilities): SettingsTab[] {
  return SETTINGS_TABS.filter((tab) =>
    can(roleKeys, tab.permission) && (!tab.capability || Boolean(caps?.[tab.capability])));
}
