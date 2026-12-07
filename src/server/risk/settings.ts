import { getTenantSettings, setOrderProtectionSettings } from "@/server/tenancy/settings";
import type { AuditActorInput } from "@/server/audit/service";
import { OrderProtectionConfigError } from "./errors";

/**
 * The store's order-protection settings (G6, #236, spec §2). Every tool is
 * off by default; with all of them off checkout behaves exactly as before.
 * Stored in `tenant_settings.data.orderProtection` (no table of its own).
 */
export type OrderProtection = {
  /** Open orders one phone may place per store-local day; null = no limit. */
  maxOrdersPerPhonePerDay: number | null;
  /** Ask for a WhatsApp code before placing a storefront order. */
  phoneConfirmation: boolean;
  /** Honeypot, checkout token and minimum time on page. */
  botCheck: boolean;
  /** The bot check's minimum seconds between the checkout page and the submit. */
  minSecondsOnPage: number;
};

export const DEFAULT_ORDER_PROTECTION: OrderProtection = {
  maxOrdersPerPhonePerDay: null,
  phoneConfirmation: false,
  botCheck: false,
  minSecondsOnPage: 4,
};

export const MAX_DAILY_LIMIT = 20;
export const MIN_SECONDS_RANGE = { min: 2, max: 120 } as const;

export async function getOrderProtection(tenantId: string): Promise<OrderProtection> {
  const stored = (await getTenantSettings(tenantId)).orderProtection ?? {};
  return {
    maxOrdersPerPhonePerDay: typeof stored.maxOrdersPerPhonePerDay === "number" ? stored.maxOrdersPerPhonePerDay : null,
    phoneConfirmation: stored.phoneConfirmation === true,
    botCheck: stored.botCheck === true,
    minSecondsOnPage: typeof stored.minSecondsOnPage === "number" ? stored.minSecondsOnPage : DEFAULT_ORDER_PROTECTION.minSecondsOnPage,
  };
}

/** Changes some settings; the rest keep their current values. Validated, audited. */
export async function setOrderProtection(
  tenantId: string, patch: Partial<OrderProtection>, audit: AuditActorInput,
): Promise<OrderProtection> {
  const current = await getOrderProtection(tenantId);
  const next = { ...current, ...patch };
  const limit = next.maxOrdersPerPhonePerDay;
  if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > MAX_DAILY_LIMIT)) {
    throw new OrderProtectionConfigError(`The daily limit must be a whole number from 1 to ${MAX_DAILY_LIMIT}, or off`);
  }
  const secs = next.minSecondsOnPage;
  if (!Number.isInteger(secs) || secs < MIN_SECONDS_RANGE.min || secs > MIN_SECONDS_RANGE.max) {
    throw new OrderProtectionConfigError(`The minimum time must be ${MIN_SECONDS_RANGE.min} to ${MIN_SECONDS_RANGE.max} seconds`);
  }
  await setOrderProtectionSettings(tenantId, {
    maxOrdersPerPhonePerDay: limit,
    phoneConfirmation: next.phoneConfirmation === true,
    botCheck: next.botCheck === true,
    minSecondsOnPage: secs,
  }, audit, current);
  return next;
}
