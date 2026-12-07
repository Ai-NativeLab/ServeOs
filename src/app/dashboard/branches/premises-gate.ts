import { getCapabilities, selectStorefrontTemplate, type VerticalId } from "@/server/verticals";

/**
 * S1: a business without premises has one implicit branch it never manages —
 * the service refuses creating or deactivating one. Its branch screens send
 * the merchant to where its fulfilment is actually set up: shipping. Null when
 * the branch screens apply.
 */
export function branchScreensRedirect(vertical: VerticalId | string | null | undefined): string | null {
  return getCapabilities(selectStorefrontTemplate(vertical as VerticalId)).premises ? null : "/dashboard/settings/shipping";
}
