import type { Tenant } from "@/server/tenancy/schema";
import type { FiscalProvider } from "./provider";
import { NoopFiscalProvider } from "./noop-provider";
import { EtaFiscalProvider } from "./eta-provider";
import { ZatcaFiscalProvider, type ZatcaConfig } from "./zatca/provider";

export * from "./provider";
export { NoopFiscalProvider } from "./noop-provider";
export { EtaFiscalProvider } from "./eta-provider";
export { ZatcaFiscalProvider, type ZatcaConfig } from "./zatca/provider";

const eta = new EtaFiscalProvider();
const noop = new NoopFiscalProvider();
const zatca = new ZatcaFiscalProvider();

/**
 * The provider for an ETA-configured caller: ETA for Egypt, the no-op for
 * everyone else. This is `resolveFiscalProvider` exactly as it was before Saudi
 * tenants had a provider, kept under its own name for the ETA worker — whose
 * `submit`/`poll` calls pass an `EtaConfig` and must never be handed a provider
 * that expects something else.
 */
export function resolveEtaFiscalProvider(tenant: Pick<Tenant, "country">): FiscalProvider {
  return tenant.country === "EG" ? eta : noop;
}

/**
 * One provider per process, chosen from the tenant's country (F1/F2): ETA
 * e-invoicing/e-receipts for Egypt, ZATCA "Fatoora" for Saudi Arabia, and the
 * no-op for every other country.
 *
 * The return type is a union because the two regimes take different config
 * objects; a caller that goes on to `submit` must know which it holds (the ETA
 * worker uses `resolveEtaFiscalProvider`, the ZATCA worker constructs its own).
 */
export function resolveFiscalProvider(tenant: Pick<Tenant, "country">): FiscalProvider | FiscalProvider<ZatcaConfig> {
  if (tenant.country === "SA") return zatca;
  return resolveEtaFiscalProvider(tenant);
}
