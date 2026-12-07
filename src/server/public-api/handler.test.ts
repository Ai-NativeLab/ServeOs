import { describe, it, expect, afterEach } from "vitest";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { InvalidTransitionError } from "@/server/ordering/errors";
import { publicApiRoute } from "./handler";
import { revokeApiKey } from "./keys";
import { seedApiKey } from "./test-helpers";

const URL_BASE = "https://app.serveos.test/api/public/v1";

function call(
  route: (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>,
  opts: { key?: string; method?: string; body?: string; headers?: Record<string, string>; path?: string } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.key !== undefined) headers.authorization = `Bearer ${opts.key}`;
  return route(new Request(`${URL_BASE}${opts.path ?? "/things"}`, { method: opts.method ?? "GET", headers, body: opts.body }), {
    params: Promise.resolve({}),
  });
}

const readRoute = publicApiRoute({ scope: "orders:read" }, async (ctx) => {
  const [{ t }] = await ctx.withTenant(async (tx) => (await tx.execute<{ t: string }>(sql`SELECT current_setting('app.tenant_id', true) AS t`)).rows);
  return { body: { tenant: t, actor: ctx.audit.actorType, apiKeyId: ctx.audit.apiKeyId } };
});

let writes = 0;
const writeRoute = publicApiRoute({ scope: "products:write", write: true }, async (_ctx, { body }) => {
  writes++;
  const parsed = z.object({ name: z.string().min(1) }).strict().parse(body);
  return { status: 201, body: { data: { name: parsed.name, n: writes } } };
});

afterEach(() => { delete process.env.PUBLIC_API_RATE_LIMIT_PER_MINUTE; });

describe("publicApiRoute: authentication", () => {
  it("401 invalid_api_key for a missing, malformed, unknown or revoked key, same body shape", async () => {
    const k = await seedApiKey(["orders:read"]);
    const bodies = [];
    for (const key of [undefined, "nope", "sos_abcdefghijkl_" + "a".repeat(43)]) {
      const res = await call(readRoute, { key });
      expect(res.status).toBe(401);
      bodies.push(await res.json());
    }
    await revokeApiKey(k.tenantId, k.keyId, k.ownerAudit);
    const revoked = await call(readRoute, { key: k.rawKey });
    expect(revoked.status).toBe(401);
    bodies.push(await revoked.json());
    for (const b of bodies) {
      expect(b.error.code).toBe("invalid_api_key");
      expect(b.error.request_id).toMatch(/^req_[0-9a-f]{32}$/);
    }
  });

  it("runs the handler inside withTenant bound to the key's tenant, with the key as audit actor", async () => {
    const k = await seedApiKey(["orders:read"]);
    const res = await call(readRoute, { key: k.rawKey });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
    expect(await res.json()).toEqual({ tenant: k.tenantId, actor: "api_key", apiKeyId: k.keyId });
  });

  it("403 tenant_unavailable when the tenant is suspended", async () => {
    const k = await seedApiKey(["orders:read"]);
    await db.update(tenants).set({ status: "suspended" }).where(eq(tenants.id, k.tenantId));
    const res = await call(readRoute, { key: k.rawKey });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("tenant_unavailable");
  });
});

describe("publicApiRoute: scopes", () => {
  it("403 insufficient_scope names the required scope and the handler never runs", async () => {
    const k = await seedApiKey(["orders:read"]);
    const before = writes;
    const res = await call(writeRoute, { key: k.rawKey, method: "POST", body: JSON.stringify({ name: "x" }) });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({ code: "insufficient_scope", details: { required: "products:write" } });
    expect(writes).toBe(before);
  });
});

describe("publicApiRoute: rate limit", () => {
  it("sets RateLimit headers and answers 429 with Retry-After past the limit", async () => {
    process.env.PUBLIC_API_RATE_LIMIT_PER_MINUTE = "2";
    const k = await seedApiKey(["orders:read"]);
    const r1 = await call(readRoute, { key: k.rawKey });
    expect(r1.headers.get("ratelimit-limit")).toBe("2");
    expect(r1.headers.get("ratelimit-remaining")).toBe("1");
    await call(readRoute, { key: k.rawKey });
    const r3 = await call(readRoute, { key: k.rawKey });
    expect(r3.status).toBe(429);
    expect(Number(r3.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await r3.json()).error.code).toBe("rate_limited");
  });
});

describe("publicApiRoute: bodies, errors and idempotency", () => {
  it("400 invalid_json and 422 validation_failed with issues", async () => {
    const k = await seedApiKey(["products:write"]);
    const bad = await call(writeRoute, { key: k.rawKey, method: "POST", body: "{nope" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe("invalid_json");
    const invalid = await call(writeRoute, { key: k.rawKey, method: "POST", body: JSON.stringify({ name: "", extra: 1 }) });
    expect(invalid.status).toBe(422);
    const b = await invalid.json();
    expect(b.error.code).toBe("validation_failed");
    expect(b.error.details.issues.length).toBeGreaterThan(0);
  });

  it("replays a write with the same Idempotency-Key and refuses a different body", async () => {
    const k = await seedApiKey(["products:write"]);
    const headers = { "idempotency-key": "order-sync-42" };
    const first = await call(writeRoute, { key: k.rawKey, method: "POST", body: JSON.stringify({ name: "a" }), headers });
    const firstBody = await first.json();
    const replay = await call(writeRoute, { key: k.rawKey, method: "POST", body: JSON.stringify({ name: "a" }), headers });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(firstBody);
    const reused = await call(writeRoute, { key: k.rawKey, method: "POST", body: JSON.stringify({ name: "b" }), headers });
    expect(reused.status).toBe(422);
    expect((await reused.json()).error.code).toBe("idempotency_key_reused");
  });

  it("maps domain errors and hides internal ones", async () => {
    const k = await seedApiKey(["orders:read"]);
    const domain = publicApiRoute({ scope: "orders:read" }, async () => { throw new InvalidTransitionError("completed", "pending"); });
    const res = await call(domain, { key: k.rawKey });
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("invalid_transition");

    const boom = publicApiRoute({ scope: "orders:read" }, async () => { throw new Error(`leak ${k.rawKey}`); });
    const orig = console.error;
    console.error = () => {};
    const res500 = await call(boom, { key: k.rawKey }).finally(() => { console.error = orig; });
    expect(res500.status).toBe(500);
    const text = await res500.text();
    expect(JSON.parse(text).error.code).toBe("internal_error");
    expect(text).not.toContain(k.rawKey);
  });
});
