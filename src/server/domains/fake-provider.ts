import type { DomainProvider, ProviderConfig, ProviderDomain } from "./provider";
import { DomainProviderError, DomainTakenError } from "./errors";

/** Second-level suffixes the fake knows, so `mystore.com.eg` is an apex. The
 *  real provider answers `apexName` itself from the public suffix list. */
const MULTI_PART_SUFFIXES = new Set([
  "com.eg", "net.eg", "org.eg", "edu.eg", "gov.eg",
  "com.sa", "net.sa", "org.sa", "edu.sa", "gov.sa",
  "co.uk", "org.uk", "com.au", "co.ae", "com.kw", "com.qa", "com.bh", "com.jo",
]);

export function fakeApexOf(name: string): string {
  const labels = name.split(".");
  const lastTwo = labels.slice(-2).join(".");
  return MULTI_PART_SUFFIXES.has(lastTwo) ? labels.slice(-3).join(".") : lastTwo;
}

type FakeState = { apexName: string; verified: boolean; dnsConfigured: boolean; redirectTo: string | null };
type Op = "add" | "verify" | "config" | "remove";

/**
 * In-memory provider for tests and local dev (`DOMAIN_PROVIDER=fake`).
 *
 * A new host starts unverified with a TXT challenge at `_vercel.<apex>`, like
 * Vercel's. Tests move it along with `setOwnershipVerified` / `setDnsConfigured`;
 * `autoConfigure` makes the next verify succeed outright, for clicking through
 * the dashboard locally. Values are documentation-range (RFC 5737) and an
 * `.invalid` CNAME so nothing here can be mistaken for a real record.
 */
export class FakeDomainProvider implements DomainProvider {
  readonly key = "fake" as const;
  readonly domains = new Map<string, FakeState>();
  readonly calls: { op: Op; name: string; redirectTo?: string }[] = [];
  /** Hosts that "belong to another project". */
  readonly takenElsewhere = new Set<string>();
  private failures = new Map<Op, Error>();

  constructor(private readonly opts: { autoConfigure?: boolean } = {}) {}

  setOwnershipVerified(name: string, verified = true): void {
    const d = this.domains.get(name);
    if (d) d.verified = verified;
  }

  setDnsConfigured(name: string, configured = true): void {
    const d = this.domains.get(name);
    if (d) d.dnsConfigured = configured;
  }

  failNext(op: Op, error: Error = new DomainProviderError(op, 503)): void {
    this.failures.set(op, error);
  }

  private maybeFail(op: Op): void {
    const e = this.failures.get(op);
    if (e) {
      this.failures.delete(op);
      throw e;
    }
  }

  private view(name: string, d: FakeState): ProviderDomain {
    return {
      name,
      apexName: d.apexName,
      verified: d.verified,
      verification: d.verified
        ? []
        : [{ type: "TXT", domain: `_vercel.${d.apexName}`, value: `vc-domain-verify=${name},fake0001`, reason: "pending_domain_verification" }],
    };
  }

  async add(name: string, opts?: { redirectTo?: string }): Promise<ProviderDomain> {
    this.calls.push({ op: "add", name, ...(opts?.redirectTo ? { redirectTo: opts.redirectTo } : {}) });
    this.maybeFail("add");
    if (this.takenElsewhere.has(name)) throw new DomainTakenError(name);
    const existing = this.domains.get(name);
    const d = existing ?? { apexName: fakeApexOf(name), verified: false, dnsConfigured: false, redirectTo: opts?.redirectTo ?? null };
    this.domains.set(name, d);
    return this.view(name, d);
  }

  async verify(name: string): Promise<ProviderDomain> {
    this.calls.push({ op: "verify", name });
    this.maybeFail("verify");
    const d = this.domains.get(name);
    if (!d) throw new DomainProviderError("verify", 400);
    if (this.opts.autoConfigure) {
      d.verified = true;
      d.dnsConfigured = true;
    }
    return this.view(name, d);
  }

  async config(name: string): Promise<ProviderConfig> {
    this.calls.push({ op: "config", name });
    this.maybeFail("config");
    const d = this.domains.get(name);
    return {
      misconfigured: !(d && d.verified && d.dnsConfigured),
      recommendedIPv4: ["203.0.113.10"],
      recommendedCNAME: ["fake-project.vercel-dns.invalid"],
    };
  }

  async remove(name: string): Promise<void> {
    this.calls.push({ op: "remove", name });
    this.maybeFail("remove");
    this.domains.delete(name);
  }
}
