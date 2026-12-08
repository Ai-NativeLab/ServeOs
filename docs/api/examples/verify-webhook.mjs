// ServeOS webhook signature verification — Node 18+, no dependencies.
// Usage inside your HTTP handler, with the RAW request body (not re-serialized JSON):
//
//   import { verifyServeOSWebhook } from "./verify-webhook.mjs";
//   const ok = verifyServeOSWebhook(process.env.SERVEOS_WEBHOOK_SECRET, rawBody, req.headers);
//   if (!ok) return res.writeHead(400).end();
//
// This file is executed by ServeOS's own end-to-end test
// (src/server/public-api/done-when.e2e.test.ts), so the documented sample is
// the code that is proven to verify a real delivery.
import { createHmac, timingSafeEqual } from "node:crypto";

const TOLERANCE_SECONDS = 300;

export function verifyServeOSWebhook(secret, rawBody, headers, nowSeconds = Math.floor(Date.now() / 1000)) {
  const get = (name) => (typeof headers.get === "function" ? headers.get(name) : headers[name]);
  const timestamp = Number(get("serveos-timestamp"));
  const signature = get("serveos-signature");
  if (!signature || !Number.isInteger(timestamp)) return false;
  // Reject replays of old deliveries.
  if (Math.abs(nowSeconds - timestamp) > TOLERANCE_SECONDS) return false;
  const expected = "v1=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  // Constant-time comparison.
  return a.length === b.length && timingSafeEqual(a, b);
}
