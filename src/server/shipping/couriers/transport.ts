import type { CourierTransport, TransportRequest, TransportResponse } from "./types";

/** Production transport: `fetch` with a timeout. Never logs the request. */
export class FetchTransport implements CourierTransport {
  constructor(private readonly timeoutMs = 15_000) {}

  async request(req: TransportRequest): Promise<TransportResponse> {
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: "error",
    });
    return { status: res.status, body: await res.text() };
  }
}

/**
 * Test transport: records every request and answers from a queue of canned
 * responses (or a responder function). Nothing leaves the process.
 */
export class RecordingTransport implements CourierTransport {
  readonly requests: TransportRequest[] = [];
  private readonly queue: (TransportResponse | ((req: TransportRequest) => TransportResponse))[] = [];

  reply(...responses: (TransportResponse | ((req: TransportRequest) => TransportResponse))[]): this {
    this.queue.push(...responses);
    return this;
  }

  async request(req: TransportRequest): Promise<TransportResponse> {
    this.requests.push(req);
    const next = this.queue.shift();
    if (!next) throw new Error(`RecordingTransport: no response queued for ${req.method} ${req.url}`);
    return typeof next === "function" ? next(req) : next;
  }
}

export const json = (status: number, body: unknown): TransportResponse => ({ status, body: JSON.stringify(body) });
