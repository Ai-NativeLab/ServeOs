import type { RoleKey, Permission } from "@/server/rbac/permissions";
import { can } from "@/server/rbac/authorize";

export type SettingsTab = { label: string; href: string; permission: Permission };

export const SETTINGS_TABS: SettingsTab[] = [
  { label: "Business Profile", href: "/dashboard/settings/profile", permission: "tenant:manage" },
  { label: "WhatsApp", href: "/dashboard/settings/whatsapp", permission: "fulfillment:manage" },
  { label: "Fulfillment", href: "/dashboard/settings/fulfillment", permission: "fulfillment:manage" },
  { label: "Taxes", href: "/dashboard/settings/taxes", permission: "fulfillment:manage" },
  { label: "Payments", href: "/dashboard/settings/payment-methods", permission: "fulfillment:manage" },
  { label: "Online payments", href: "/dashboard/settings/online-payments", permission: "payments:manage" },
  { label: "Deposits & rules", href: "/dashboard/settings/deposits", permission: "payments:manage" },
  { label: "Staff", href: "/dashboard/settings/staff", permission: "staff:invite" },
  { label: "Billing", href: "/dashboard/settings/billing", permission: "billing:manage" },
  { label: "POS devices", href: "/dashboard/settings/pos-devices", permission: "tenant:manage" },
];

export function visibleSettingsTabs(roleKeys: RoleKey[]): SettingsTab[] {
  return SETTINGS_TABS.filter((tab) => can(roleKeys, tab.permission));
}
