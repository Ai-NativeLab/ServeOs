import { request } from "node:https";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { isBlockedAddress } from "./url-guard";

export type WebhookRequest = { url: string; headers: Record<string, string>; body: string };
/** `statusCode` null = no HTTP response (timeout, refused, blocked). `error` is a short class, never a body. */
export type WebhookResponse = { statusCode: number | null; error: string | null; durationMs: number };
export type WebhookTransport = (req: WebhookRequest) => Promise<WebhookResponse>;

export const DELIVERY_TIMEOUT_MS = 10_000;

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * DNS resolution that refuses internal addresses AND pins the connection to
 * what it approved: `https.request` connects to exactly the address this
 * callback hands back, so a rebinding answer between a check and the connect
 * cannot reach an internal host.
 */
export function guardedLookup(hostname: string, options: { all?: boolean } | number, cb: LookupCb): void {
  dnsLookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err, "");
    const list = addrs as LookupAddress[];
    if (list.length === 0 || list.some((a) => isBlockedAddress(a.address))) {
      const e = new Error("blocked_address") as NodeJS.ErrnoException;
      e.code = "EBLOCKED";
      return cb(e, "");
    }
    if (typeof options === "object" && options.all) return cb(null, list);
    return cb(null, list[0].address, list[0].family);
  });
}

/**
 * The production transport: https only, guarded + pinned DNS, 10 s budget for
 * the whole exchange, NO redirects (node's https never follows them; a 3xx is
 * reported as a failed attempt), response body discarded unread.
 */
export const httpsTransport: WebhookTransport = (req) => new Promise((resolve) => {
  const started = Date.now();
  const done = (statusCode: number | null, error: string | null) =>
    resolve({ statusCode, error, durationMs: Date.now() - started });
  let url: URL;
  try { url = new URL(req.url); } catch { return done(null, "invalid_url"); }
  if (url.protocol !== "https:") return done(null, "https_required");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isBlockedAddress(host)) return done(null, "blocked_address");

  let settled = false;
  const finish = (code: number | null, error: string | null) => { if (!settled) { settled = true; done(code, error); } };
  const r = request(url, {
    method: "POST",
    headers: { ...req.headers, "content-length": String(Buffer.byteLength(req.body)) },
    lookup: guardedLookup as never,
    timeout: DELIVERY_TIMEOUT_MS,
    signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
  }, (res) => {
    finish(res.statusCode ?? null, null);
    res.destroy(); // the status is all we record; never read the body
  });
  r.on("timeout", () => { r.destroy(new Error("timeout")); });
  r.on("error", (e: NodeJS.ErrnoException) => {
    const cls = e.code === "EBLOCKED" || e.message === "blocked_address" ? "blocked_address"
      : e.name === "AbortError" || e.name === "TimeoutError" || e.message === "timeout" ? "timeout"
      : e.code ? `connection_error:${e.code}` : "connection_error";
    finish(null, cls);
  });
  r.end(req.body);
});
