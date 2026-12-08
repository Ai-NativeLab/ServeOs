import { Agent, request } from "node:https";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { ALLOWED_WEBHOOK_PORTS, isBlockedAddress } from "./url-guard";

export type WebhookRequest = { url: string; headers: Record<string, string>; body: string };
/** `statusCode` null = no HTTP response (timeout, refused, blocked). `error` is a short class, never a body. */
export type WebhookResponse = { statusCode: number | null; error: string | null; durationMs: number };
export type WebhookTransport = (req: WebhookRequest) => Promise<WebhookResponse>;

export const DELIVERY_TIMEOUT_MS = 10_000;

/**
 * Webhook requests never go through a proxy. A dedicated agent built with no
 * `proxyEnv` ignores HTTP(S)_PROXY / NO_PROXY even when the process opts into
 * NODE_USE_ENV_PROXY (which only configures the global agent): a proxy would
 * resolve and connect on our behalf, bypassing the pinned, guarded lookup.
 * No keep-alive, so every delivery re-resolves through the guard.
 */
export const webhookAgent = new Agent({ keepAlive: false });

/** The error class recorded for a failed request: never a socket error code. */
export function classifyTransportError(e: NodeJS.ErrnoException): string {
  if (e.code === "EBLOCKED" || e.message === "blocked_address") return "blocked_address";
  if (e.name === "AbortError" || e.name === "TimeoutError" || e.message === "timeout") return "timeout";
  return "connection_error";
}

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
  if (!ALLOWED_WEBHOOK_PORTS.has(url.port)) return done(null, "port_not_allowed");

  let settled = false;
  const finish = (code: number | null, error: string | null) => { if (!settled) { settled = true; done(code, error); } };
  const r = request(url, {
    method: "POST",
    headers: { ...req.headers, "content-length": String(Buffer.byteLength(req.body)) },
    agent: webhookAgent,
    lookup: guardedLookup as never,
    timeout: DELIVERY_TIMEOUT_MS,
    signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
  }, (res) => {
    finish(res.statusCode ?? null, null);
    res.destroy(); // the status is all we record; never read the body
  });
  r.on("timeout", () => { r.destroy(new Error("timeout")); });
  r.on("error", (e: NodeJS.ErrnoException) => { finish(null, classifyTransportError(e)); });
  r.end(req.body);
});
