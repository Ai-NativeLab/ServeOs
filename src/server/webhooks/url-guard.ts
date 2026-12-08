import { BlockList, isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { DomainError, type Locale } from "@/shared/errors";

export class UnsafeWebhookUrlError extends DomainError {
  readonly code = "unsafe_webhook_url";
  constructor(public reason: string) {
    super(`Webhook URL refused: ${reason}`);
    this.name = "UnsafeWebhookUrlError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "عنوان الويب هوك غير مسموح به" : `This URL can't be used: ${this.reason}`;
  }
}

/**
 * Every address a webhook may never reach (SSRF). IPv4-mapped and NAT64 IPv6
 * forms are unwrapped to their IPv4 address first, so `::ffff:10.0.0.1` and
 * `64:ff9b::a00:1` are judged as 10.0.0.1.
 */
const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
  ["2001:db8::", 32], ["100::", 64], ["2001::", 23], ["2002::", 16], ["64:ff9b:1::", 48],
] as const) blocked.addSubnet(net, prefix, "ipv6");

/** Eight 16-bit groups of an IPv6 address (handles `::` and a dotted IPv4 tail). */
function v6Groups(addr: string): number[] | null {
  let a = addr.toLowerCase().split("%")[0];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (dotted) {
    const o = dotted[1].split(".").map(Number);
    a = a.slice(0, -dotted[1].length) + `${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, tail] = a.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail ? tail.split(":") : [];
  const fill = a.includes("::") ? 8 - h.length - t.length : 0;
  const groups = [...h, ...Array(fill).fill("0"), ...t].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

function embeddedV4(groups: number[]): string {
  return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, "ipv4");
  if (family !== 6) return true; // not an IP at all: refuse rather than guess
  const g = v6Groups(address);
  if (!g) return true;
  const mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  const compat = g.slice(0, 6).every((x) => x === 0) && !(g[6] === 0 && g[7] <= 1); // deprecated ::a.b.c.d
  // IPv4-translated (SIIT, ::ffff:0:a.b.c.d, ::ffff:0:0/96): never a real
  // receiver, and a stack that honours it reaches the embedded IPv4 — refuse.
  const translated = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0;
  if (translated) return true;
  if (mapped || nat64 || compat) return blocked.check(embeddedV4(g), "ipv4");
  return blocked.check(address, "ipv6");
}

/**
 * Webhooks go to the standard HTTPS ports only. Any public port would let a
 * tenant aim signed POSTs at arbitrary services (mail, databases, admin
 * panels) on any public host, with ServeOS as the source.
 */
export const ALLOWED_WEBHOOK_PORTS = new Set(["", "443", "8443"]);

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;
const systemResolver: Resolver = (host) => lookup(host, { all: true, verbatim: true });

/**
 * Registration-time check: https only, no credentials, and the host — literal
 * or every address it resolves to now — must be public. Delivery re-checks
 * through the transport's pinned lookup, so a later DNS change cannot slip an
 * internal address in between.
 */
export async function assertSafeWebhookUrl(raw: string, resolve: Resolver = systemResolver): Promise<URL> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new UnsafeWebhookUrlError("not a valid URL"); }
  if (url.protocol !== "https:") throw new UnsafeWebhookUrlError("must use https");
  if (url.username || url.password) throw new UnsafeWebhookUrlError("must not contain credentials");
  if (raw.length > 2000) throw new UnsafeWebhookUrlError("too long");
  if (!ALLOWED_WEBHOOK_PORTS.has(url.port)) throw new UnsafeWebhookUrlError("port must be 443 or 8443");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new UnsafeWebhookUrlError("points at a private or reserved address");
    return url;
  }
  if (host === "localhost" || host.endsWith(".localhost") || !host.includes(".")) {
    throw new UnsafeWebhookUrlError("must be a public host name");
  }
  let addrs: { address: string }[];
  try { addrs = await resolve(host); } catch { throw new UnsafeWebhookUrlError("host name does not resolve"); }
  if (addrs.length === 0) throw new UnsafeWebhookUrlError("host name does not resolve");
  if (addrs.some((a) => isBlockedAddress(a.address))) {
    throw new UnsafeWebhookUrlError("resolves to a private or reserved address");
  }
  return url;
}
