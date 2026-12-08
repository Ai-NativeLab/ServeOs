import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// ── signing-secret storage (AES-256-GCM) ────────────────────────────────────

/** Used only outside production when WEBHOOK_SECRET_KEY is unset (dev, tests). */
const DEV_KEY = createHash("sha256").update("serveos-dev-webhook-secret-key").digest();

export class WebhookKeyNotConfiguredError extends Error {
  constructor() {
    super("WEBHOOK_SECRET_KEY is not set; webhook endpoints cannot be created or signed in production");
    this.name = "WebhookKeyNotConfiguredError";
  }
}

function encryptionKey(): Buffer {
  const raw = process.env.WEBHOOK_SECRET_KEY;
  if (raw) {
    const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
    if (key.length !== 32) throw new Error("WEBHOOK_SECRET_KEY must be 32 bytes (64 hex chars or base64)");
    return key;
  }
  if (process.env.NODE_ENV === "production") throw new WebhookKeyNotConfiguredError();
  return DEV_KEY;
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url")}`;
}

export function decryptSecret(stored: string): string {
  if (!stored.startsWith("v1:")) throw new Error("unknown secret format");
  const buf = Buffer.from(stored.slice(3), "base64url");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
}

export function generateSigningSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

// ── signatures ──────────────────────────────────────────────────────────────

/** `v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>` */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/**
 * The receiver's check, exactly as documented in docs/api/public-v1.md:
 * reject stale timestamps (replay window), compare in constant time.
 */
export function verifyWebhookSignature(opts: {
  secret: string; body: string; signatureHeader: string | null; timestampHeader: string | null;
  toleranceSeconds?: number; now?: number;
}): boolean {
  const ts = Number(opts.timestampHeader);
  if (!opts.signatureHeader || !Number.isInteger(ts)) return false;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > (opts.toleranceSeconds ?? 300)) return false;
  const expected = Buffer.from(signWebhook(opts.secret, ts, opts.body));
  const given = Buffer.from(opts.signatureHeader);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
