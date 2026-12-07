import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Encryption at rest for the advertising tokens a merchant pastes into the
 * dashboard (Meta Conversions API, TikTok Events API).
 *
 * AES-256-GCM under one deployment key, `TRACKING_SECRET_KEY` (32 random bytes,
 * base64). The additional authenticated data is `tracking:<tenantId>:<field>`,
 * so a ciphertext copied into another tenant's row — or into the other token
 * column — fails authentication instead of decrypting into the wrong store.
 *
 * Why not fiscal's `env://` references: those suit a once-per-tenant,
 * operator-assisted ETA setup; an ad token is self-served by the merchant from
 * a form. The masking rule is fiscal's, unchanged — see `./settings`.
 *
 * Format: `v1:<iv b64>:<tag b64>:<ciphertext b64>`. Errors never carry the
 * plaintext or the key.
 */
export const SECRET_KEY_ENV = "TRACKING_SECRET_KEY";

export class SecretKeyMissingError extends Error {
  constructor() {
    super(`${SECRET_KEY_ENV} is not set to a base64 32-byte key; tracking tokens cannot be stored or read.`);
    this.name = "SecretKeyMissingError";
  }
}

function key(): Buffer {
  const raw = process.env[SECRET_KEY_ENV];
  if (!raw) throw new SecretKeyMissingError();
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new SecretKeyMissingError();
  return k;
}

export function hasSecretKey(): boolean {
  try {
    key();
    return true;
  } catch {
    return false;
  }
}

const aad = (tenantId: string, field: string) => Buffer.from(`tracking:${tenantId}:${field}`, "utf8");

export function sealSecret(plaintext: string, tenantId: string, field: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(aad(tenantId, field));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

export function openSecret(sealed: string, tenantId: string, field: string): string {
  const k = key();
  const [version, iv, tag, ct] = sealed.split(":");
  if (version !== "v1" || !iv || !tag || ct === undefined) throw new Error("unrecognised sealed secret format");
  const decipher = createDecipheriv("aes-256-gcm", k, Buffer.from(iv, "base64"));
  decipher.setAAD(aad(tenantId, field));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]).toString("utf8");
}
