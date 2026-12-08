export { customDomains, DOMAIN_STATUSES, type DomainStatus, type DnsRecord, type CustomDomainRow } from "./schema";
export {
  addCustomDomain, refreshCustomDomain, removeCustomDomain, getCustomDomain, REFRESH_THROTTLE_MS,
  disableCustomDomain, alertMisconfiguredDomain,
  type CustomDomainView, type CustomDomainHostView, type DomainDeps, type StatusTransition,
} from "./service";
export { normalizeHostname, companionOf } from "./hostname";
export type { DomainProvider, ProviderDomain, ProviderConfig, OwnershipChallenge } from "./provider";
export { VercelDomainProvider, fetchTransport, type VercelTransport } from "./vercel-provider";
export { FakeDomainProvider } from "./fake-provider";
export { activeDomainProvider } from "./active-provider";
export {
  InvalidDomainError, DomainTakenError, DomainAlreadyConfiguredError, NoCustomDomainError,
  DomainsNotConfiguredError, ProviderRejectedDomainError, DomainProviderError,
} from "./errors";
export { storePrimaryUrl, storePrimaryHost, type PrimaryUrlTenant } from "./primary-url";
export { checkAllCustomDomains, type DomainSweepResult } from "./sweep";
