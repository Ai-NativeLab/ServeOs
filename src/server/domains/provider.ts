/**
 * The hosting provider's domain API, behind one interface (spec D10).
 *
 * The service never knows which provider it talks to. `VercelDomainProvider`
 * is the production one; `FakeDomainProvider` backs tests and local dev. The
 * shapes below are the subset of Vercel's project-domain and domain-config
 * responses the service needs, named in our terms.
 */

/** One way to prove ownership — Vercel returns TXT records at `_vercel.<apex>`. */
export type OwnershipChallenge = { type: string; domain: string; value: string; reason: string };

export type ProviderDomain = {
  name: string;
  /** The registrable domain (`mystore.com.eg` for `www.mystore.com.eg`). */
  apexName: string;
  /** Ownership verified for use on our project. */
  verified: boolean;
  /** Outstanding challenges; empty once verified. */
  verification: OwnershipChallenge[];
};

export type ProviderConfig = {
  /** False when DNS points at the provider AND it can issue the certificate. */
  misconfigured: boolean;
  /** Rank-ordered values for an apex A record. */
  recommendedIPv4: string[];
  /** Rank-ordered values for a subdomain CNAME record. */
  recommendedCNAME: string[];
};

export interface DomainProvider {
  readonly key: "vercel" | "fake";
  /** Registers a host on the project; `redirectTo` makes it a 308 redirect host. */
  add(name: string, opts?: { redirectTo?: string }): Promise<ProviderDomain>;
  /** Re-checks the ownership challenge. "Not yet" is `verified: false`, not an error. */
  verify(name: string): Promise<ProviderDomain>;
  /** DNS / certificate readiness. */
  config(name: string): Promise<ProviderConfig>;
  /** Idempotent: removing an unknown host succeeds. */
  remove(name: string): Promise<void>;
}
