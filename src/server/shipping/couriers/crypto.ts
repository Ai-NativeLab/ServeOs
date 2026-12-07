import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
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
/** GCM tag length, pinned (review item 10): a shorter tag would be accepted otherwise. */
const TAG_BYTES = 16;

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
  const cipher = createCipheriv("aes-256-gcm", key(), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aadBytes(aad));
  const ct = Buffer.concat([cipher.update(JSON.stringify(creds), "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

export function decryptCredentials<T extends CourierCredentials = CourierCredentials>(stored: string, aad: Aad): T {
  const [version, iv, tag, ct] = stored.split(":");
  if (version !== VERSION || !iv || !tag || !ct) throw new Error("Unreadable courier credentials");
  const tagBytes = Buffer.from(tag, "base64");
  if (tagBytes.length !== TAG_BYTES) throw new Error("Unreadable courier credentials");
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"), { authTagLength: TAG_BYTES });
  decipher.setAAD(aadBytes(aad));
  decipher.setAuthTag(tagBytes);
  const pt = Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]);
  return JSON.parse(pt.toString("utf8")) as T;
}

/** HKDF `info` for the webhook-token key: a distinct label, so it is never the AES key itself (review item 10). */
const WEBHOOK_KEY_LABEL = "serveos/courier-webhook-token/v1";

/** The HMAC key for webhook tokens, derived from the master key with HKDF-SHA256. */
function webhookKey(): Buffer {
  return Buffer.from(hkdfSync("sha256", key(), Buffer.alloc(0), Buffer.from(WEBHOOK_KEY_LABEL, "utf8"), 32));
}

/**
 * The token a courier must echo on webhooks to `endpointKey` (fake, Bosta: a
 * static custom header is the only mechanism Bosta documents). Derived, not
 * stored: HMAC-SHA256 under a key derived with HKDF from the master key with
 * its own label, so the encryption key is never used directly as a MAC key.
 * Rotating the endpoint key (`rotateCourierWebhook`) changes the token too.
 */
export function webhookToken(endpointKey: string): string {
  return createHmac("sha256", webhookKey()).update(endpointKey).digest("base64url");
}

/** Constant-time comparison; false for a missing or differently sized value. */
export function tokensEqual(expected: string, given: string | null | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(given, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
