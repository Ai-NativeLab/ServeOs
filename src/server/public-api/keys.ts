import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, count, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { sha256Hex } from "@/server/audit/canonical";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { apiKeys, type ApiKey } from "./schema";
import { isApiScope, type ApiScope } from "./scopes";
import { ApiKeyLimitError, ApiKeyNotFoundError, InvalidApiKeyInputError } from "./errors";

export const MAX_ACTIVE_KEYS = 10;
const LAST_USED_RESOLUTION_MS = 60_000;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const KEY_RE = /^sos_([a-z2-7]{12})_([A-Za-z0-9_-]{43})$/;

/** What every surface may see of a key: never the hash, never the secret. */
export type ApiKeyView = Omit<ApiKey, "secretHash" | "scopes"> & { scopes: ApiScope[] };
export type ResolvedApiKey = Pick<ApiKey, "id" | "tenantId" | "prefix" | "name" | "lastUsedAt"> & { scopes: ApiScope[] };

function toView(row: ApiKey): ApiKeyView {
  const { secretHash: _omit, ...rest } = row;
  void _omit;
  return { ...rest, scopes: row.scopes.filter(isApiScope) };
}

function randomPrefix(): string {
  // 256 is a multiple of 32, so `byte % 32` is unbiased.
  return Array.from(randomBytes(12), (b) => BASE32[b % 32]).join("");
}

/** Shape only: whether `raw` could be a key (used to rate-limit failed lookups per address). */
export function isWellFormedApiKey(raw: string): boolean {
  return KEY_RE.test(raw);
}

/** A fresh `sos_<prefix>_<secret>`: 60 random bits of public prefix, 256 of secret. */
export function generateApiKey(): { prefix: string; secret: string; secretHash: string } {
  const prefix = randomPrefix();
  const secret = `sos_${prefix}_${randomBytes(32).toString("base64url")}`;
  return { prefix, secret, secretHash: sha256Hex(secret) };
}

export function parseApiKey(raw: string): { prefix: string } | null {
  const m = KEY_RE.exec(raw);
  return m ? { prefix: m[1] } : null;
}

function validateInput(input: { name: string; scopes: string[] }): { name: string; scopes: ApiScope[] } {
  const name = input.name.trim();
  if (!name || name.length > 60) throw new InvalidApiKeyInputError("Name must be 1-60 characters");
  const scopes = [...new Set(input.scopes)];
  if (scopes.length === 0) throw new InvalidApiKeyInputError("Choose at least one scope");
  const bad = scopes.find((s) => !isApiScope(s));
  if (bad) throw new InvalidApiKeyInputError(`Unknown scope: ${bad}`);
  return { name, scopes: scopes as ApiScope[] };
}

function auditCtx(tenantId: string, audit: AuditActorInput) {
  return { tenantId, actorUserId: audit.actorUserId ?? null, fingerprint: audit.fingerprint ?? emptyFingerprint() };
}

/** Metadata names the key (prefix, name, scopes) — never the secret or its hash. */
function keyMeta(row: Pick<ApiKey, "prefix" | "name" | "scopes">, audit: AuditActorInput, extra: Record<string, unknown> = {}) {
  return { prefix: row.prefix, name: row.name, scopes: row.scopes, roleKey: audit.roleKey ?? null, ...extra };
}

async function insertKey(tx: Tx, tenantId: string, name: string, scopes: ApiScope[], createdByUserId: string | null) {
  const { prefix, secret, secretHash } = generateApiKey();
  const [row] = await tx.insert(apiKeys)
    .values({ tenantId, name, scopes, prefix, secretHash, createdByUserId })
    .returning();
  return { row, secret };
}

/** Owner action. The returned `secret` is the only time the full key exists outside the caller. */
export async function createApiKey(
  tenantId: string,
  input: { name: string; scopes: ApiScope[] },
  audit: AuditActorInput,
): Promise<{ key: ApiKeyView; secret: string }> {
  const { name, scopes } = validateInput(input);
  return withTenant(tenantId, async (tx) => {
    // Serialize concurrent creates for this tenant so the cap holds.
    await tx.execute(sqlLock(tenantId));
    const [{ n }] = await tx.select({ n: count() }).from(apiKeys)
      .where(and(eq(apiKeys.tenantId, tenantId), isNull(apiKeys.revokedAt)));
    if (Number(n) >= MAX_ACTIVE_KEYS) throw new ApiKeyLimitError(MAX_ACTIVE_KEYS);
    const { row, secret } = await insertKey(tx, tenantId, name, scopes, audit.actorUserId ?? null);
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "api_key.created", entityType: "api_key", entityId: row.id,
      summary: `API key "${row.name}" (${row.prefix}) created`, metadata: keyMeta(row, audit), actorType: audit.actorType,
    }, tx);
    return { key: toView(row), secret };
  });
}

export async function listApiKeys(tenantId: string): Promise<ApiKeyView[]> {
  const rows = await db.select().from(apiKeys).where(eq(apiKeys.tenantId, tenantId)).orderBy(desc(apiKeys.createdAt));
  return rows.map(toView);
}

async function revokeInTx(tx: Tx, tenantId: string, keyId: string): Promise<ApiKey> {
  const [row] = await tx.update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.tenantId, tenantId), isNull(apiKeys.revokedAt)))
    .returning();
  if (!row) throw new ApiKeyNotFoundError();
  return row;
}

export async function revokeApiKey(tenantId: string, keyId: string, audit: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const row = await revokeInTx(tx, tenantId, keyId);
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "api_key.revoked", entityType: "api_key", entityId: row.id,
      summary: `API key "${row.name}" (${row.prefix}) revoked`, metadata: keyMeta(row, audit), actorType: audit.actorType,
    }, tx);
  });
}

/** New key, same name and scopes; the old one is revoked in the same transaction. */
export async function rotateApiKey(tenantId: string, keyId: string, audit: AuditActorInput): Promise<{ key: ApiKeyView; secret: string }> {
  return withTenant(tenantId, async (tx) => {
    const old = await revokeInTx(tx, tenantId, keyId);
    const { row, secret } = await insertKey(tx, tenantId, old.name, old.scopes.filter(isApiScope), audit.actorUserId ?? null);
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "api_key.rotated", entityType: "api_key", entityId: row.id,
      summary: `API key "${row.name}" rotated (${old.prefix} → ${row.prefix})`,
      metadata: keyMeta(row, audit, { replacedKeyId: old.id, replacedPrefix: old.prefix }), actorType: audit.actorType,
    }, tx);
    return { key: toView(row), secret };
  });
}

/**
 * Bearer value → key, or null. Unknown prefix, wrong secret, revoked key and
 * malformed input are indistinguishable to the caller. The digest comparison
 * is constant-time; the prefix lookup is not secret (it is displayed).
 */
export async function resolveApiKey(raw: string): Promise<ResolvedApiKey | null> {
  const parsed = parseApiKey(raw);
  if (!parsed) return null;
  const [row] = await db.select().from(apiKeys).where(eq(apiKeys.prefix, parsed.prefix)).limit(1);
  if (!row) return null;
  const presented = Buffer.from(sha256Hex(raw), "hex");
  const stored = Buffer.from(row.secretHash, "hex");
  if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) return null;
  if (row.revokedAt) return null;
  return {
    id: row.id, tenantId: row.tenantId, prefix: row.prefix, name: row.name, lastUsedAt: row.lastUsedAt,
    scopes: row.scopes.filter(isApiScope),
  };
}

/**
 * Bookkeeping, not a domain mutation: stamps `last_used_at` at most once a
 * minute (guarded in SQL too, so concurrent requests do not pile up writes).
 */
export async function touchLastUsed(key: Pick<ResolvedApiKey, "id" | "lastUsedAt">, now = new Date()): Promise<void> {
  if (key.lastUsedAt && now.getTime() - key.lastUsedAt.getTime() < LAST_USED_RESOLUTION_MS) return;
  const threshold = new Date(now.getTime() - LAST_USED_RESOLUTION_MS);
  await db.update(apiKeys)
    .set({ lastUsedAt: now })
    .where(and(eq(apiKeys.id, key.id), or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, threshold))));
}

function sqlLock(tenantId: string) {
  return sql`SELECT pg_advisory_xact_lock(hashtext(${"api_keys:" + tenantId})::bigint)`;
}
