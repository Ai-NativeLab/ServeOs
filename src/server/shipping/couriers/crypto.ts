import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CourierNotConfiguredError } from "./errors";
import type { CourierCode, CourierCredentials } from "./types";

/**
 * Courier credentials at rest: AES-256-GCM, a random 96-bit IV per write, the
 * tenant id and courier bound as additional authenticated data (a ciphertext
 * copied onto another tenant's row fails authentication instead of decrypting).
 * Format `v1:<iv>:<tag>:<ciphertext>`, base64 parts. The `v1` prefix leaves room
 * to rotate the key without guessing which one wrote a row.
 *
 * The key is COURIER_CREDENTIALS_KEY (32 bytes, base64). Without it nothing is
 * stored: there is no plaintext fallback.
 */

const VERSION = "v1";

function key(): Buffer {
  const raw = process.env.COURIER_CREDENTIALS_KEY;
  if (!raw) throw new CourierNotConfiguredError();
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new CourierNotConfiguredError();
  return k;
}

export function credentialsKeyConfigured(): boolean {
  try {
    key();
    return true;
  } catch {
    return false;
  }
}

type Aad = { tenantId: string; courier: CourierCode };
const aadBytes = (a: Aad) => Buffer.from(`${a.tenantId}|${a.courier}`, "utf8");

export function encryptCredentials(creds: CourierCredentials, aad: Aad): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(aadBytes(aad));
  const ct = Buffer.concat([cipher.update(JSON.stringify(creds), "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

export function decryptCredentials<T extends CourierCredentials = CourierCredentials>(stored: string, aad: Aad): T {
  const [version, iv, tag, ct] = stored.split(":");
  if (version !== VERSION || !iv || !tag || !ct) throw new Error("Unreadable courier credentials");
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  decipher.setAAD(aadBytes(aad));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  const pt = Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]);
  return JSON.parse(pt.toString("utf8")) as T;
}

/**
 * The token a courier must echo on webhooks to `endpointKey` (fake, Bosta: a
 * static custom header is the only mechanism Bosta documents). Derived, not
 * stored: HMAC-SHA256 under a key separated from the encryption key's use.
 */
export function webhookToken(endpointKey: string): string {
  return createHmac("sha256", key()).update(`courier-webhook|${endpointKey}`).digest("base64url");
}

/** Constant-time comparison; false for a missing or differently sized value. */
export function tokensEqual(expected: string, given: string | null | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(given, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
