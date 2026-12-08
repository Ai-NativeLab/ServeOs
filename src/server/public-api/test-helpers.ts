import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import type { AuditActorInput } from "@/server/audit/service";
import { createApiKey } from "./keys";
import type { ApiScope } from "./scopes";

let n = 0;

/** A live tenant on the given plan with one owner-ish user (the key creator). */
export async function seedApiTenant(
  opts: { plan?: "basic" | "pro"; status?: "active" | "trial" | "suspended" } = {},
): Promise<{ tenantId: string; userId: string; ownerAudit: AuditActorInput }> {
  const i = n++;
  const [t] = await db.insert(tenants).values({
    slug: `papi-${i}-${Math.random().toString(36).slice(2, 7)}`, name: "API T", country: "EG",
    status: opts.status ?? "active",
  }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, opts.plan ?? "pro");
  const [u] = await db.insert(users).values({
    tenantId: t.id, name: "Owner", email: `owner-papi-${i}-${t.id.slice(0, 6)}@x.com`, status: "active",
  }).returning();
  return {
    tenantId: t.id,
    userId: u.id,
    ownerAudit: { actorUserId: u.id, actorType: "user", roleKey: "owner", fingerprint: emptyFingerprint() },
  };
}

/** A tenant plus a key holding `scopes`; returns the raw key for Bearer use. */
export async function seedApiKey(scopes: ApiScope[], opts: Parameters<typeof seedApiTenant>[0] = {}) {
  const t = await seedApiTenant(opts);
  const { key, secret } = await createApiKey(t.tenantId, { name: "Test key", scopes }, t.ownerAudit);
  return { ...t, keyId: key.id, rawKey: secret };
}

/**
 * A live store (branch accepting orders, one published 100.00 product in a
 * category) plus a key with `scopes`. Built on the POS fixture so the order
 * path is the real one.
 */
export async function seedStoreWithKey(scopes: ApiScope[]) {
  const { seedPosContext } = await import("@/server/pos/test-helpers");
  const pos = await seedPosContext("owner");
  const ownerAudit: AuditActorInput = { actorUserId: pos.ctx.cashierUserId, actorType: "user", roleKey: "owner", fingerprint: emptyFingerprint() };
  const { key, secret } = await createApiKey(pos.tenantId, { name: "Store key", scopes }, ownerAudit);
  return { tenantId: pos.tenantId, branchId: pos.branchId, productId: pos.productId, userId: pos.ctx.cashierUserId, keyId: key.id, rawKey: secret, ownerAudit };
}

/** Drive a route module's handler the way Next does. */
export function callRoute<P extends Record<string, string>>(
  handler: (req: Request, ctx: { params: Promise<P> }) => Promise<Response>,
  opts: { key: string; method?: string; path: string; body?: unknown; params?: P; headers?: Record<string, string> },
): Promise<Response> {
  const req = new Request(`https://app.serveos.test/api/public/v1${opts.path}`, {
    method: opts.method ?? "GET",
    headers: { authorization: `Bearer ${opts.key}`, "content-type": "application/json", ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return handler(req, { params: Promise.resolve((opts.params ?? {}) as P) });
}
