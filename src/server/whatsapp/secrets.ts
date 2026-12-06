import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { whatsappAccountSecrets, type WhatsappAccount } from "./schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Where a connected number's Meta business token lives, and how a reference
 * to it is resolved at send time.
 *
 * `whatsapp_accounts.tokenRef` is always a REFERENCE, never the token — that
 * table has no RLS, so one unscoped query there must not be able to return a
 * credential. Two reference schemes resolve:
 *
 *   db://<accountId>   the token Embedded Signup issued, encrypted with
 *                      AES-256-GCM and stored in `whatsapp_account_secrets`
 *                      (FORCE RLS). This is what lets a merchant connect with
 *                      no developer step.
 *   env://<NAME>       an operator-set environment variable. The original
 *                      dev/sandbox path; still honoured for rows that use it.
 *
 * STORED FORM:  v1.<key id>.<iv>.<tag>.<ciphertext>   (base64url segments)
 *   key id  first 8 hex chars of SHA-256(key) — names the key without
 *           revealing it, so the right one is chosen instead of guessed.
 *   iv      exactly 12 random bytes;  tag  exactly 16 bytes. Both lengths are
 *           checked before decrypting: GCM would otherwise accept a truncated
 *           tag, which is a weaker forgery target.
 *   The ciphertext is bound to its tenant and account as additional
 *   authenticated data, so a row copied onto another account does not open.
 *
 * KEY ROTATION, with no merchant having to reconnect:
 *   1. set WHATSAPP_TOKEN_ENCRYPTION_KEY_PREVIOUS to the current key,
 *   2. set WHATSAPP_TOKEN_ENCRYPTION_KEY to the new key, deploy.
 *   Every token is re-sealed under the new key the next time it is used; once
 *   none carries the old key id, the PREVIOUS variable can be removed.
 *
 * A token that cannot be opened raises `TokenUnavailableError`. Callers treat
 * that as "this number needs reconnecting" (see account-health.ts), never as a
 * send that merely failed.
 */
const KEY_ENV = "WHATSAPP_TOKEN_ENCRYPTION_KEY";
const PREVIOUS_KEY_ENV = "WHATSAPP_TOKEN_ENCRYPTION_KEY_PREVIOUS";
const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * The stored token for an account cannot be produced. Carries no secret.
 *
 * `not_configured` is different in kind from the rest: the DEPLOYMENT has no
 * usable encryption key at all, so no number's token can be read. That is the
 * operator's to fix and says nothing about any one number. Every other reason
 * is about this number's own stored credential (no row, sealed under a key we
 * no longer hold, or failing authentication) — fixed by reconnecting it.
 */
export class TokenUnavailableError extends Error {
  constructor(public readonly reason: "missing" | "unknown_key" | "malformed" | "authentication_failed" | "not_configured") {
    super(`WhatsApp token unavailable: ${reason}`);
    this.name = "TokenUnavailableError";
  }
}

type AccountRef = { id: string; tenantId: string };
type Key = { id: string; bytes: Buffer };

function parseKey(envName: string): Key | null {
  const raw = process.env[envName]?.trim();
  if (!raw) return null;
  const bytes = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (bytes.length !== 32) return null;
  return { id: createHash("sha256").update(bytes).digest("hex").slice(0, 8), bytes };
}

/** True when the deployment holds a usable 32-byte key (base64 or hex). */
export function tokenEncryptionConfigured(): boolean {
  return parseKey(KEY_ENV) !== null;
}

function currentKey(): Key {
  const key = parseKey(KEY_ENV);
  if (!key) throw new Error(`${KEY_ENV} is not set to a 32-byte key (base64 or hex)`);
  return key;
}

function aad(account: AccountRef): Buffer {
  return Buffer.from(`${account.tenantId}:${account.id}`);
}

/** Encrypts under the CURRENT key. Exported for tests and for re-sealing. */
export function sealToken(token: string, account: AccountRef): string {
  const key = currentKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key.bytes, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(account));
  const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [VERSION, key.id, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

function openWith(sealed: string, account: AccountRef): { token: string; keyId: string } {
  const [version, keyId, ivPart, tagPart, bodyPart] = sealed.split(".");
  if (version !== VERSION || !keyId || !ivPart || !tagPart || bodyPart === undefined) {
    throw new TokenUnavailableError("malformed");
  }
  const iv = Buffer.from(ivPart, "base64url");
  const tag = Buffer.from(tagPart, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new TokenUnavailableError("malformed");

  const current = parseKey(KEY_ENV);
  if (!current) throw new TokenUnavailableError("not_configured");
  const key = [current, parseKey(PREVIOUS_KEY_ENV)].find((k) => k?.id === keyId);
  if (!key) throw new TokenUnavailableError("unknown_key");

  try {
    const decipher = createDecipheriv("aes-256-gcm", key.bytes, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(account));
    decipher.setAuthTag(tag);
    const token = Buffer.concat([decipher.update(Buffer.from(bodyPart, "base64url")), decipher.final()]).toString("utf8");
    return { token, keyId };
  } catch {
    throw new TokenUnavailableError("authentication_failed");
  }
}

/** Decrypts with whichever configured key (current or previous) sealed it. */
export function openToken(sealed: string, account: AccountRef): string {
  return openWith(sealed, account).token;
}

/**
 * Encrypts and stores the token for an account ON THE CALLER'S TX (which must
 * be that tenant's `withTenant` transaction) and returns the reference to put
 * in `whatsapp_accounts.tokenRef`.
 */
export async function storeAccountToken(
  tx: Tx, account: { id: string; tenantId: string }, token: string,
): Promise<string> {
  const ciphertext = sealToken(token, account);
  // Upsert: reconnecting a number replaces its token in place.
  await tx.insert(whatsappAccountSecrets)
    .values({ accountId: account.id, tenantId: account.tenantId, ciphertext })
    .onConflictDoUpdate({ target: whatsappAccountSecrets.accountId, set: { ciphertext, createdAt: new Date() } });
  return `db://${account.id}`;
}

/** Destroys an account's stored token, on the caller's tenant tx. */
export async function deleteAccountToken(tx: Tx, accountId: string): Promise<void> {
  await tx.delete(whatsappAccountSecrets).where(eq(whatsappAccountSecrets.accountId, accountId));
}

/**
 * Resolves an account's token reference to the live Meta access token, or
 * throws `TokenUnavailableError`. A token opened with the PREVIOUS key is
 * re-sealed under the current one on the way out.
 */
export async function resolveToken(
  account: Pick<WhatsappAccount, "id" | "tenantId" | "tokenRef">,
): Promise<string> {
  const { tokenRef } = account;

  if (tokenRef.startsWith("env://")) {
    const v = process.env[tokenRef.slice("env://".length)];
    if (!v) throw new TokenUnavailableError("missing");
    return v;
  }

  if (tokenRef.startsWith("db://")) {
    const [row] = await withTenant(account.tenantId, (tx) =>
      tx.select().from(whatsappAccountSecrets).where(eq(whatsappAccountSecrets.accountId, account.id)).limit(1));
    if (!row) throw new TokenUnavailableError("missing");

    const { token, keyId } = openWith(row.ciphertext, account);
    const current = parseKey(KEY_ENV);
    if (current && current.id !== keyId) {
      await withTenant(account.tenantId, (tx) => tx.update(whatsappAccountSecrets)
        .set({ ciphertext: sealToken(token, account) })
        .where(eq(whatsappAccountSecrets.accountId, account.id)));
    }
    return token;
  }

  throw new Error(`Unsupported WhatsApp token ref scheme: ${tokenRef.split("://")[0]}`);
}
