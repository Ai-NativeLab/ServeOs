import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Paymob's transaction-callback HMAC, exactly as documented on
 * https://developers.paymob.com/paymob-docs/webhook-callbacks-and-hmac/hmac/hmac-transaction-callback
 * (read 2026-12-07): the values of these keys, in THIS order, concatenated with
 * no separator, HMAC-SHA512 with the merchant's HMAC secret, compared with the
 * `hmac` query parameter. For the POST (processed) callback the values come
 * from `obj`; `obj.id` and `obj.order.id` are the two nested ids.
 *
 * Booleans render lowercase (`true`/`false`) — the page's own worked string
 * shows `…EGPfalsefalse…`. How Paymob renders a NULL value is NOT documented
 * (addendum §A9.2); we render null/undefined as the empty string.
 */
export const PAYMOB_HMAC_FIELDS = [
  "amount_cents",
  "created_at",
  "currency",
  "error_occured",
  "has_parent_transaction",
  "id",
  "integration_id",
  "is_3d_secure",
  "is_auth",
  "is_capture",
  "is_refunded",
  "is_standalone_payment",
  "is_voided",
  "order.id",
  "owner",
  "pending",
  "source_data.pan",
  "source_data.sub_type",
  "source_data.type",
  "success",
] as const;

function pick(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function render(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number" || typeof v === "string") return String(v);
  // An object where a scalar belongs is not something Paymob signs; render it
  // as nothing so the signature simply fails to verify.
  return "";
}

export function paymobHmacString(obj: Record<string, unknown>): string {
  return PAYMOB_HMAC_FIELDS.map((f) => render(pick(obj, f))).join("");
}

export function signPaymobObj(obj: Record<string, unknown>, hmacSecret: string): string {
  return createHmac("sha512", hmacSecret).update(paymobHmacString(obj)).digest("hex");
}

const HEX_512 = /^[0-9a-fA-F]{128}$/;

/** Constant-time comparison on equal-length buffers; any malformed input is simply `false`. */
export function verifyPaymobHmac(obj: Record<string, unknown>, received: string | null | undefined, hmacSecret: string): boolean {
  if (!hmacSecret) return false;
  if (typeof received !== "string" || !HEX_512.test(received)) return false;
  const expected = Buffer.from(signPaymobObj(obj, hmacSecret), "hex");
  const got = Buffer.from(received.toLowerCase(), "hex");
  if (expected.length !== got.length) return false;
  return timingSafeEqual(expected, got);
}
