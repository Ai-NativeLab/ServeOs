"use server";
import { revalidatePath } from "next/cache";
import { requireTenantManagePermission } from "../profile-permission";
import { actionAudit } from "@/server/audit/action-context";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import { getEnv } from "@/env";
import { activeDomainProvider } from "@/server/domains/active-provider";
import { addCustomDomain, refreshCustomDomain, removeCustomDomain, type DomainDeps } from "@/server/domains/service";
import { DomainsNotConfiguredError } from "@/server/domains/errors";
import type { DomainStatus } from "@/server/domains/schema";
import { domainErrorValue } from "../../action-errors";

const PAGE = "/dashboard/settings/domain";

async function deps(ctx: DashboardContext): Promise<DomainDeps> {
  const provider = activeDomainProvider();
  if (!provider) throw new DomainsNotConfiguredError();
  return { provider, root: getEnv().ROOT_DOMAIN, audit: await actionAudit(ctx) };
}

/** Owner only (`tenant:manage`), re-checked here, never trusted to the page. */
export async function addDomainAction(formData: FormData): Promise<void | { error: string }> {
  const ctx = await requireTenantManagePermission();
  try {
    await addCustomDomain(ctx.tenantId, String(formData.get("hostname") ?? ""), await deps(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(PAGE);
}

/** "Check now", and the page's poll while a domain is being set up. The
 *  service throttles provider rounds, so a poll cannot hammer the provider. */
export async function refreshDomainAction(): Promise<{ status: DomainStatus } | { error: string }> {
  const ctx = await requireTenantManagePermission();
  try {
    const { view } = await refreshCustomDomain(ctx.tenantId, await deps(ctx));
    revalidatePath(PAGE);
    return { status: view.status };
  } catch (e) {
    return domainErrorValue(e);
  }
}

export async function removeDomainAction(): Promise<void | { error: string }> {
  const ctx = await requireTenantManagePermission();
  try {
    await removeCustomDomain(ctx.tenantId, await deps(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath(PAGE);
  revalidatePath("/dashboard");
}
