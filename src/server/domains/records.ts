import { relativeName } from "./hostname";
import type { OwnershipChallenge, ProviderConfig } from "./provider";
import type { DnsRecord, DomainStatus } from "./schema";

/**
 * The DNS records the owner must create for one host (spec D10): the
 * provider's ownership TXT while ownership is unverified, then the routing
 * record — an A record for an apex (the DNS spec forbids a CNAME there), a
 * CNAME for anything else. Values come from the provider's rank-1
 * recommendation; nothing is hard-coded, because Vercel issues per-project
 * CNAME targets. With no recommendation yet, the routing record is omitted
 * rather than guessed.
 */
export function buildDnsRecords(
  hostname: string,
  apexName: string,
  verification: OwnershipChallenge[],
  config: ProviderConfig | null,
): DnsRecord[] {
  const records: DnsRecord[] = verification.map((c) => ({
    type: "TXT", host: c.domain, name: relativeName(c.domain, apexName), value: c.value, purpose: "ownership",
  }));
  const isApex = hostname === apexName;
  const value = isApex ? config?.recommendedIPv4[0] : config?.recommendedCNAME[0];
  if (value) {
    records.push({ type: isApex ? "A" : "CNAME", host: hostname, name: relativeName(hostname, apexName), value, purpose: "routing" });
  }
  return records;
}

/**
 * The status state machine (spec D7). A host that has been live and is no
 * longer healthy is `misconfigured` (it keeps routing); one that has never
 * been live is `pending` until ownership is verified, then `verified` until
 * DNS points at the provider.
 */
export function nextStatus(previous: DomainStatus, everLive: boolean, verified: boolean, misconfigured: boolean): DomainStatus {
  if (verified && !misconfigured) return "certificate_issued";
  if (everLive || previous === "certificate_issued" || previous === "misconfigured") return "misconfigured";
  return verified ? "verified" : "pending";
}

/** Has this host ever been live? Only such hosts are routed. */
export function routes(status: DomainStatus): boolean {
  return status === "certificate_issued" || status === "misconfigured";
}
