/**
 * Hostname validation for custom domains (spec D1/D6).
 *
 * What the owner types is untrusted: it may carry a scheme, a path, capitals,
 * a trailing dot or Unicode. It is reduced to one lowercase ASCII (punycode)
 * hostname or rejected with a reason the dashboard can word. Nothing here
 * touches the network or the database.
 */
export type HostnameRejection = "empty" | "invalid" | "ip_address" | "reserved";
export type NormalizedHostname = { ok: true; hostname: string } | { ok: false; reason: HostnameRejection };

/** Parents a store may never claim, on any environment. */
const PLATFORM_PARENTS = ["serveos.tech", "serveos.com", "vercel.app", "vercel.com", "localhost"];

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isUnder(hostname: string, parent: string): boolean {
  return hostname === parent || hostname.endsWith(`.${parent}`);
}

/** The root, its parent when the root is itself a subdomain (QA's
 *  `qa.serveos.tech` → `serveos.tech`), and the fixed platform parents. */
function reservedParents(root: string): string[] {
  const r = root.split(":")[0].toLowerCase();
  const labels = r.split(".");
  const parent = labels.length > 2 ? labels.slice(1).join(".") : null;
  return [r, ...(parent ? [parent] : []), ...PLATFORM_PARENTS];
}

export function normalizeHostname(input: string, root: string): NormalizedHostname {
  let s = input.trim().toLowerCase();
  if (!s) return { ok: false, reason: "empty" };

  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split(/[/?#]/, 1)[0];
  if (!s) return { ok: false, reason: "empty" };
  if (s.includes("@")) return { ok: false, reason: "invalid" };
  if (s.startsWith("[") || (s.match(/:/g)?.length ?? 0) > 1) return { ok: false, reason: "ip_address" };
  if (s.includes(":")) return { ok: false, reason: "invalid" }; // a port
  s = s.replace(/\.$/, "");
  if (s.includes("*")) return { ok: false, reason: "invalid" };
  if (IPV4.test(s)) return { ok: false, reason: "ip_address" };

  let hostname: string;
  try {
    // WHATWG URL parsing gives IDNA → punycode for free, and refuses
    // characters no hostname may contain.
    hostname = new URL(`http://${s}`).hostname;
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (IPV4.test(hostname)) return { ok: false, reason: "ip_address" };

  if (reservedParents(root).some((p) => isUnder(hostname, p))) return { ok: false, reason: "reserved" };

  const labels = hostname.split(".");
  if (hostname.length > 253 || labels.length < 2) return { ok: false, reason: "invalid" };
  if (!labels.every((l) => LABEL.test(l))) return { ok: false, reason: "invalid" };
  if (!TLD.test(labels[labels.length - 1])) return { ok: false, reason: "invalid" };
  return { ok: true, hostname };
}

/**
 * The redirect host that goes with a primary (spec D1): the `www` form of an
 * apex, or the apex of a `www` host. `apex` is the provider's `apexName`.
 */
export function companionOf(hostname: string, apex: string): string | null {
  if (hostname === apex) return `www.${apex}`;
  if (hostname === `www.${apex}`) return apex;
  return null;
}

/** The DNS record name relative to the apex zone: "@" for the apex itself. */
export function relativeName(hostname: string, apex: string): string {
  if (hostname === apex) return "@";
  return hostname.endsWith(`.${apex}`) ? hostname.slice(0, -(apex.length + 1)) : hostname;
}
