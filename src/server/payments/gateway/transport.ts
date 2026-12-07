/**
 * Every byte a gateway sends over the network goes through this interface, so
 * tests drive `PaymobGateway` with a fake transport and no network at all, and
 * production has exactly one place that calls `fetch`.
 */
export type TransportRequest = {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  /** JSON-serialisable body, or undefined for GET. */
  body?: unknown;
  timeoutMs: number;
};

export type TransportResponse = {
  status: number;
  /** Parsed JSON, or null when the body was empty / not JSON. */
  body: unknown;
};

/** Thrown for "we do not know what happened": timeout, DNS, reset. Never carries the request (it holds credentials). */
export class TransportError extends Error {
  constructor(public readonly kind: "timeout" | "network") {
    super(`gateway transport ${kind}`);
    this.name = "TransportError";
  }
}

export interface GatewayTransport {
  send(req: TransportRequest): Promise<TransportResponse>;
}

export const fetchTransport: GatewayTransport = {
  async send(req) {
    let res: Response;
    try {
      res = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        signal: AbortSignal.timeout(req.timeoutMs),
        redirect: "error",
        cache: "no-store",
      });
    } catch (e) {
      // Only the kind leaves this function: the underlying error can echo the
      // URL and, for some runtimes, request headers.
      const name = e instanceof Error ? e.name : "";
      throw new TransportError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
    }
    const text = await res.text().catch(() => "");
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: res.status, body };
  },
};
