import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { CredentialsKeyMissingError } from "./errors";

/**
 * Merchant gateway secrets at rest: AES-256-GCM under `PAYMENT_CREDENTIALS_KEY`
 * (base64 of 32 random bytes; generate with `openssl rand -base64 32`).
 *
 * WHY NOT THE FISCAL PATTERN. ETA credentials are operator-provisioned
 * environment variables that a config row only *names* (`env://…`,
 * `fiscal/config.ts`). A merchant connecting their own Paymob account from the
 * dashboard has no operator in the loop, so the secret itself has to be
 * stored — and is therefore encrypted, with the key outside the database.
 *
 * The AAD binds a ciphertext to its tenant and provider: a row copied (or a
 * value pasted) into another tenant's config fails authentication instead of
 * quietly handing tenant A's secret key to tenant B's payments.
 *
 * Format: `v1:<iv b64>:<ciphertext b64>:<tag b64>`. The version prefix is
 * what a future key rotation reads.
 */
export type SealedSecrets = { secretKey: string; apiKey: string; hmacSecret: string };

function key(): Buffer {
  const raw = process.env.PAYMENT_CREDENTIALS_KEY;
  if (!raw) throw new CredentialsKeyMissingError();
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new CredentialsKeyMissingError();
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

const aad = (tenantId: string, provider: string) => Buffer.from(`${tenantId}|${provider}`, "utf8");

export function sealCredentials(tenantId: string, provider: string, secrets: SealedSecrets): string {
  const k = key();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", k, iv);
  cipher.setAAD(aad(tenantId, provider));
  const ct = Buffer.concat([cipher.update(JSON.stringify(secrets), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), ct.toString("base64"), cipher.getAuthTag().toString("base64")].join(":");
}

export function openCredentials(tenantId: string, provider: string, sealed: string): SealedSecrets {
  const [version, ivB64, ctB64, tagB64] = sealed.split(":");
  if (version !== "v1" || !ivB64 || !ctB64 || !tagB64) throw new Error("unreadable gateway credentials");
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(ivB64, "base64"));
  decipher.setAAD(aad(tenantId, provider));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  let plain: string;
  try {
    plain = Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
  } catch {
    // Never the cause: it says nothing useful and must not grow a payload later.
    throw new Error("gateway credentials failed authentication");
  }
  const parsed = JSON.parse(plain) as Partial<SealedSecrets>;
  if (typeof parsed.secretKey !== "string" || typeof parsed.apiKey !== "string" || typeof parsed.hmacSecret !== "string") {
    throw new Error("unreadable gateway credentials");
  }
  return { secretKey: parsed.secretKey, apiKey: parsed.apiKey, hmacSecret: parsed.hmacSecret };
}
