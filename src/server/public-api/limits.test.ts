import { describe, it, expect, afterEach } from "vitest";
import { publicApiRoute } from "./handler";
import { createApiKey } from "./keys";
import { seedApiKey } from "./test-helpers";
import { MAX_BODY_BYTES } from "./limits";

const URL_BASE = "https://app.serveos.test/api/public/v1/things";

function call(
  route: (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>,
  opts: { key?: string; method?: string; body?: BodyInit; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.key !== undefined) headers.authorization = `Bearer ${opts.key}`;
  return route(new Request(URL_BASE, { method: opts.method ?? "GET", headers, body: opts.body, duplex: "half" } as RequestInit), {
    params: Promise.resolve({}),
  });
}

const readRoute = publicApiRoute({ scope: "orders:read" }, async () => ({ body: { ok: true } }));
let writes = 0;
const writeRoute = publicApiRoute({ scope: "products:write", write: true }, async () => { writes++; return { status: 201, body: { ok: true } }; });

afterEach(() => {
  delete process.env.PUBLIC_API_RATE_LIMIT_PER_MINUTE;
  delete process.env.PUBLIC_API_TENANT_RATE_LIMIT_PER_MINUTE;
  delete process.env.PUBLIC_API_UNAUTH_LIMIT_PER_MINUTE;
});

describe("rate limits (#262 review)", () => {
  it("a tenant's keys share one tenant-wide limit: more keys do not multiply it", async () => {
    process.env.PUBLIC_API_RATE_LIMIT_PER_MINUTE = "2";
    process.env.PUBLIC_API_TENANT_RATE_LIMIT_PER_MINUTE = "3";
    const a = await seedApiKey(["orders:read"]);
    const { secret: b } = await createApiKey(a.tenantId, { name: "second", scopes: ["orders:read"] }, a.ownerAudit);
    expect((await call(readRoute, { key: a.rawKey })).status).toBe(200);
    expect((await call(readRoute, { key: a.rawKey })).status).toBe(200);
    const b1 = await call(readRoute, { key: b });
    expect(b1.status).toBe(200);
    expect(b1.headers.get("ratelimit-remaining")).toBe("0"); // the tenant budget is the tighter one now
    const b2 = await call(readRoute, { key: b }); // b's own budget has room; the tenant's does not
    expect(b2.status).toBe(429);
    expect((await b2.json()).error.code).toBe("rate_limited");
    expect(Number(b2.headers.get("retry-after"))).toBeGreaterThan(0);

    const other = await seedApiKey(["orders:read"]); // another business is unaffected
    expect((await call(readRoute, { key: other.rawKey })).status).toBe(200);
  });

  it("limits unknown-but-well-formed keys per address, without affecting other addresses", async () => {
    process.env.PUBLIC_API_UNAUTH_LIMIT_PER_MINUTE = "2";
    const fake = `sos_${"a".repeat(12)}_${"b".repeat(43)}`;
    const from = (ip: string) => ({ "x-forwarded-for": ip });
    expect((await call(readRoute, { key: fake, headers: from("203.0.113.9") })).status).toBe(401);
    expect((await call(readRoute, { key: fake, headers: from("203.0.113.9") })).status).toBe(401);
    const third = await call(readRoute, { key: fake, headers: from("203.0.113.9") });
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).not.toBeNull();
    expect((await call(readRoute, { key: fake, headers: from("198.51.100.7") })).status).toBe(401);
    // A malformed key never reaches the lookup, so it is not counted here (it is answered 401 at once).
    expect((await call(readRoute, { key: "nope", headers: from("192.0.2.1") })).status).toBe(401);
  });
});

describe("request body size (#262 review)", () => {
  it("refuses an oversized body with 413 before running the handler, declared or streamed", async () => {
    const k = await seedApiKey(["products:write"]);
    const before = writes;
    const big = JSON.stringify({ name: "x".repeat(MAX_BODY_BYTES) });
    const declared = await call(writeRoute, { key: k.rawKey, method: "POST", body: big, headers: { "content-length": String(big.length) } });
    expect(declared.status).toBe(413);
    expect((await declared.json()).error.code).toBe("payload_too_large");

    const stream = new ReadableStream<Uint8Array>({
      start(c) { for (let i = 0; i < 4; i++) c.enqueue(new TextEncoder().encode("x".repeat(MAX_BODY_BYTES / 2))); c.close(); },
    });
    const streamed = await call(writeRoute, { key: k.rawKey, method: "POST", body: stream });
    expect(streamed.status).toBe(413);
    expect(writes).toBe(before);

    expect((await call(writeRoute, { key: k.rawKey, method: "POST", body: JSON.stringify({ name: "ok" }) })).status).toBe(201);
  });
});
