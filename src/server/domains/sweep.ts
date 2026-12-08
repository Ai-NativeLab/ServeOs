import { db } from "@/db/client";
import { hasFeature } from "@/server/entitlements";
import { tenants } from "@/server/tenancy/schema";
import type { DomainProvider } from "./provider";
import { alertMisconfiguredDomain, disableCustomDomain, getCustomDomain, refreshCustomDomain } from "./service";

export type DomainSweepResult =
  | { checked: number; disabled: number; alerted: number; failed: number }
  | { skipped: "no_provider" };

/**
 * The scheduled re-check (spec D11), run on the daily worker tick — the only
 * cron slot Vercel Hobby allows. Store by store (the domain rows are FORCE
 * RLS): a store whose plan lost `custom_domain` is switched off; every other
 * store with a domain is re-verified with the provider, and a domain that has
 * turned misconfigured alerts its owners once. One store's failure is
 * counted and logged, never allowed to stop the rest.
 *
 * Writes nothing itself; every write happens in the audited service calls.
 */
export async function checkAllCustomDomains(
  provider: DomainProvider | null,
  opts: { root: string; now?: Date },
): Promise<DomainSweepResult> {
  if (!provider) return { skipped: "no_provider" };
  const now = opts.now ?? new Date();
  const result = { checked: 0, disabled: 0, alerted: 0, failed: 0 };
  const all = await db.select({ id: tenants.id }).from(tenants);
  for (const { id } of all) {
    try {
      if (!(await getCustomDomain(id))) continue;
      const entitled = await hasFeature(id, "custom_domain").catch(() => false);
      if (!entitled) {
        if (await disableCustomDomain(id, now)) result.disabled += 1;
        continue;
      }
      await refreshCustomDomain(id, { provider, root: opts.root, force: true, now });
      result.checked += 1;
      if (await alertMisconfiguredDomain(id, now)) result.alerted += 1;
    } catch (error) {
      result.failed += 1;
      console.error("custom domain check failed", { tenantId: id, error });
    }
  }
  return result;
}
