import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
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
 *                      AES-256-GCM under WHATSAPP_TOKEN_ENCRYPTION_KEY and
 *                      stored in `whatsapp_account_secrets` (FORCE RLS). This
 *                      is what lets a merchant connect with no developer step.
 *   env://<NAME>       an operator-set environment variable. The original
 *                      dev/sandbox path; still honoured for rows that use it.
 *
 * The ciphertext is bound to its tenant and account (additional authenticated
 * data), so a row copied onto another account does not decrypt. Rotating the
 * key invalidates stored tokens: merchants would have to reconnect.
 */
const KEY_ENV = "WHATSAPP_TOKEN_ENCRYPTION_KEY";
const VERSION = "v1";

function encryptionKey(): Buffer | null {
  const raw = process.env[KEY_ENV]?.trim();
  if (!raw) return null;
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  return key.length === 32 ? key : null;
}

/** True when the deployment holds a usable 32-byte key (base64 or hex). */
export function tokenEncryptionConfigured(): boolean {
  return encryptionKey() !== null;
}

function requireKey(): Buffer {
  const key = encryptionKey();
  if (!key) throw new Error(`${KEY_ENV} is not set to a 32-byte key (base64 or hex)`);
  return key;
}

function aad(account: { id: string; tenantId: string }): Buffer {
  return Buffer.from(`${account.tenantId}:${account.id}`);
}

function seal(token: string, account: { id: string; tenantId: string }): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", requireKey(), iv);
  cipher.setAAD(aad(account));
  const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

function open(sealed: string, account: { id: string; tenantId: string }): string {
  const [version, iv, tag, body] = sealed.split(".");
  if (version !== VERSION || !iv || !tag || !body) throw new Error("WhatsApp token is stored in an unknown format");
  const decipher = createDecipheriv("aes-256-gcm", requireKey(), Buffer.from(iv, "base64url"));
  decipher.setAAD(aad(account));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
}

/**
 * Encrypts and stores the token for an account ON THE CALLER'S TX (which must
 * be that tenant's `withTenant` transaction) and returns the reference to put
 * in `whatsapp_accounts.tokenRef`.
 */
export async function storeAccountToken(
  tx: Tx, account: { id: string; tenantId: string }, token: string,
): Promise<string> {
  await tx.insert(whatsappAccountSecrets).values({
    accountId: account.id, tenantId: account.tenantId, ciphertext: seal(token, account),
  });
  return `db://${account.id}`;
}

/** Destroys an account's stored token, on the caller's tenant tx. */
export async function deleteAccountToken(tx: Tx, accountId: string): Promise<void> {
  await tx.delete(whatsappAccountSecrets).where(eq(whatsappAccountSecrets.accountId, accountId));
}

/** Resolves an account's token reference to the live Meta access token. */
export async function resolveToken(
  account: Pick<WhatsappAccount, "id" | "tenantId" | "tokenRef">,
): Promise<string> {
  const { tokenRef } = account;

  if (tokenRef.startsWith("env://")) {
    const v = process.env[tokenRef.slice("env://".length)];
    if (!v) throw new Error(`WhatsApp token ref unresolved: ${tokenRef}`);
    return v;
  }

  if (tokenRef.startsWith("db://")) {
    const [row] = await withTenant(account.tenantId, (tx) =>
      tx.select().from(whatsappAccountSecrets).where(eq(whatsappAccountSecrets.accountId, account.id)).limit(1));
    if (!row) throw new Error("WhatsApp token ref unresolved: no stored token for this account");
    return open(row.ciphertext, account);
  }

  throw new Error(`Unsupported WhatsApp token ref scheme: ${tokenRef.split("://")[0]}`);
}
