import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { apiKeys } from "./schema";
import {
  createApiKey, listApiKeys, revokeApiKey, rotateApiKey, resolveApiKey, touchLastUsed,
  parseApiKey, MAX_ACTIVE_KEYS,
} from "./keys";
import { ApiKeyLimitError, ApiKeyNotFoundError, InvalidApiKeyInputError } from "./errors";
import { seedApiTenant } from "./test-helpers";

describe("api keys: create", () => {
  it("returns the full key once and stores only the prefix and a sha256 hash", async () => {
    const t = await seedApiTenant();
    const { key, secret } = await createApiKey(t.tenantId, { name: "ERP", scopes: ["products:read"] }, t.ownerAudit);

    expect(secret).toMatch(/^sos_[a-z2-7]{12}_[A-Za-z0-9_-]{43}$/);
    expect(secret.startsWith(`sos_${key.prefix}_`)).toBe(true);
    expect(key).not.toHaveProperty("secretHash");

    const [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(row.secretHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(secret.slice(17));
  });

  it("refuses unknown scopes, empty scopes and a blank name", async () => {
    const t = await seedApiTenant();
    await expect(createApiKey(t.tenantId, { name: "x", scopes: [] }, t.ownerAudit)).rejects.toBeInstanceOf(InvalidApiKeyInputError);
    await expect(createApiKey(t.tenantId, { name: "x", scopes: ["admin:all" as never] }, t.ownerAudit)).rejects.toBeInstanceOf(InvalidApiKeyInputError);
    await expect(createApiKey(t.tenantId, { name: "  ", scopes: ["orders:read"] }, t.ownerAudit)).rejects.toBeInstanceOf(InvalidApiKeyInputError);
  });

  it("caps active keys per tenant", async () => {
    const t = await seedApiTenant();
    for (let i = 0; i < MAX_ACTIVE_KEYS; i++) {
      await createApiKey(t.tenantId, { name: `k${i}`, scopes: ["orders:read"] }, t.ownerAudit);
    }
    await expect(createApiKey(t.tenantId, { name: "one too many", scopes: ["orders:read"] }, t.ownerAudit))
      .rejects.toBeInstanceOf(ApiKeyLimitError);
  });

  it("audits creation without the secret or hash in metadata", async () => {
    const t = await seedApiTenant();
    const { key, secret } = await createApiKey(t.tenantId, { name: "ERP", scopes: ["orders:read"] }, t.ownerAudit);
    const events = await withTenant(t.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.entityId, key.id)));
    expect(events.map((e) => e.action)).toEqual(["api_key.created"]);
    const blob = JSON.stringify(events);
    expect(blob).not.toContain(secret);
    const [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(blob).not.toContain(row.secretHash);
    expect(events[0].metadata).toMatchObject({ prefix: key.prefix, scopes: ["orders:read"], name: "ERP" });
  });
});

describe("api keys: resolve", () => {
  it("resolves a valid key to its tenant and scopes", async () => {
    const t = await seedApiTenant();
    const { key, secret } = await createApiKey(t.tenantId, { name: "ERP", scopes: ["orders:read", "products:write"] }, t.ownerAudit);
    const resolved = await resolveApiKey(secret);
    expect(resolved).toMatchObject({ id: key.id, tenantId: t.tenantId, prefix: key.prefix });
    expect(resolved?.scopes.sort()).toEqual(["orders:read", "products:write"]);
  });

  it("returns null for a wrong secret on a real prefix, garbage, and a revoked key", async () => {
    const t = await seedApiTenant();
    const { key, secret } = await createApiKey(t.tenantId, { name: "ERP", scopes: ["orders:read"] }, t.ownerAudit);
    const tampered = secret.slice(0, -2) + (secret.endsWith("AA") ? "BB" : "AA");
    expect(await resolveApiKey(tampered)).toBeNull();
    expect(await resolveApiKey("sos_abc")).toBeNull();
    expect(await resolveApiKey("")).toBeNull();
    await revokeApiKey(t.tenantId, key.id, t.ownerAudit);
    expect(await resolveApiKey(secret)).toBeNull();
  });

  it("parses only the documented shape", () => {
    expect(parseApiKey("sos_abcdefghijkl_" + "a".repeat(43))).toEqual({ prefix: "abcdefghijkl" });
    expect(parseApiKey("sos_ABCDEFGHIJKL_" + "a".repeat(43))).toBeNull();
    expect(parseApiKey("sk_abcdefghijkl_" + "a".repeat(43))).toBeNull();
  });
});

describe("api keys: revoke / rotate / list", () => {
  it("never revokes another tenant's key", async () => {
    const a = await seedApiTenant();
    const b = await seedApiTenant();
    const { key, secret } = await createApiKey(a.tenantId, { name: "A", scopes: ["orders:read"] }, a.ownerAudit);
    await expect(revokeApiKey(b.tenantId, key.id, b.ownerAudit)).rejects.toBeInstanceOf(ApiKeyNotFoundError);
    expect(await resolveApiKey(secret)).not.toBeNull();
  });

  it("rotate issues a new key with the same name and scopes and revokes the old one", async () => {
    const t = await seedApiTenant();
    const first = await createApiKey(t.tenantId, { name: "ERP", scopes: ["orders:read"] }, t.ownerAudit);
    const second = await rotateApiKey(t.tenantId, first.key.id, t.ownerAudit);
    expect(second.key.id).not.toBe(first.key.id);
    expect(second.key.name).toBe("ERP");
    expect(second.key.scopes).toEqual(["orders:read"]);
    expect(await resolveApiKey(first.secret)).toBeNull();
    expect(await resolveApiKey(second.secret)).not.toBeNull();
    const actions = await withTenant(t.tenantId, (tx) => tx.select({ a: auditEvents.action }).from(auditEvents));
    expect(actions.map((r) => r.a)).toContain("api_key.rotated");
  });

  it("lists this tenant's keys only, newest first, without hashes", async () => {
    const a = await seedApiTenant();
    const b = await seedApiTenant();
    await createApiKey(a.tenantId, { name: "one", scopes: ["orders:read"] }, a.ownerAudit);
    await createApiKey(a.tenantId, { name: "two", scopes: ["orders:read"] }, a.ownerAudit);
    await createApiKey(b.tenantId, { name: "b", scopes: ["orders:read"] }, b.ownerAudit);
    const list = await listApiKeys(a.tenantId);
    expect(list.map((k) => k.name)).toEqual(["two", "one"]);
    expect(list[0]).not.toHaveProperty("secretHash");
  });

  it("touchLastUsed stamps at most once a minute", async () => {
    const t = await seedApiTenant();
    const { secret } = await createApiKey(t.tenantId, { name: "ERP", scopes: ["orders:read"] }, t.ownerAudit);
    const k = (await resolveApiKey(secret))!;
    const t0 = new Date("2026-12-09T10:00:00Z");
    await touchLastUsed(k, t0);
    await touchLastUsed({ ...k, lastUsedAt: t0 }, new Date("2026-12-09T10:00:30Z"));
    let [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, k.id));
    expect(row.lastUsedAt?.toISOString()).toBe(t0.toISOString());
    await touchLastUsed({ ...k, lastUsedAt: t0 }, new Date("2026-12-09T10:01:01Z"));
    [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, k.id));
    expect(row.lastUsedAt?.toISOString()).toBe("2026-12-09T10:01:01.000Z");
  });
});
