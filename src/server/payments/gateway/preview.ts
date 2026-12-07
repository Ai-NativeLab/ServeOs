import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Owner preview of online payment while the store's gateway is in TEST mode
 * (#49 review). Shoppers are never offered a test-mode gateway — a test
 * payment is free goods — so the only way to try the flow end to end is a
 * short-lived token the owner mints from Settings → Online payments. The
 * storefront turns it into a host-only cookie (`/api/payments/preview`);
 * checkout, the order route and "Pay now" offer the test gateway only while it
 * verifies for THAT store.
 *
 * Format: `<base64url payload>.<base64url HMAC-SHA256>`, payload
 * `{ t: tenantId, u: ownerUserId, e: expiry epoch ms }`. The key is derived
 * from `PAYMENT_CREDENTIALS_KEY` (no new secret to provision); without it there
 * is no gateway at all, and every token is refused.
 */

export const PREVIEW_COOKIE = "serveos_payment_preview";
export const PREVIEW_TTL_MS = 30 * 60_000;

function signingKey(): Buffer | null {
  const raw = process.env.PAYMENT_CREDENTIALS_KEY;
  if (!raw) return null;
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) return null;
  return createHmac("sha256", k).update("serveos:payment-preview:v1").digest();
}

const sign = (key: Buffer, payload: string) => createHmac("sha256", key).update(payload).digest("base64url");

export function mintPreviewToken(tenantId: string, userId: string, now = new Date()): string {
  const key = signingKey();
  if (!key) throw new Error("PAYMENT_CREDENTIALS_KEY is not configured");
  const payload = Buffer.from(JSON.stringify({ t: tenantId, u: userId, e: now.getTime() + PREVIEW_TTL_MS })).toString("base64url");
  return `${payload}.${sign(key, payload)}`;
}

export function verifyPreviewToken(token: string | null | undefined, tenantId: string, now = new Date()): boolean {
  const key = signingKey();
  if (!key || typeof token !== "string" || token.length > 1024) return false;
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== undefined) return false;
  const expected = Buffer.from(sign(key, payload));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false;
  try {
    const body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { t?: unknown; e?: unknown };
    return body.t === tenantId && typeof body.e === "number" && body.e > now.getTime();
  } catch {
    return false;
  }
}
