import { NextRequest, NextResponse } from "next/server";
import { headers } from "next/headers";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { uploadPaymentProof, type ProofUploadFailure } from "@/server/payments/offline/proof-upload";
import { PROOF_MAX_BYTES } from "@/server/payments/offline/proof-limits";
import { webFingerprint } from "@/server/audit/fingerprint";
import { createI18n, type MessageKey } from "@/lib/i18n";
import { isUuid } from "@/lib/uuid";

/**
 * Customer-facing receipt upload for offline payments (R4).
 *
 * Deliberately NOT /api/media-upload: that route demands a staff dashboard
 * session, and a shopper at checkout has none. This one is open to an
 * unauthenticated visitor, so:
 *
 *  - it is bound to the storefront host — the tenant comes from the Host the
 *    proxy classified, never from the body;
 *  - it requires a same-site `Origin`: the browser sets that header itself on
 *    every cross-origin and every POST fetch, so a page on another site (or
 *    another store) cannot spend a shopper's upload allowance, and a bare
 *    script has to at least lie about who it is;
 *  - the body is read through a byte cap whether or not it declares a length;
 *  - type sniffing, the hourly caps and storage live in `uploadPaymentProof`.
 *
 * It answers with the upload's id only. Checkout sends that id with the order.
 */
const MESSAGES: Record<ProofUploadFailure, MessageKey> = {
  unsupported_type: "checkout.proofBadType",
  too_large: "checkout.proofTooLarge",
  rate_limited: "checkout.proofRateLimited",
  not_available: "checkout.proofUnavailable",
  not_configured: "checkout.proofUploadFailed",
  storage_failed: "checkout.proofUploadFailed",
};

/** Multipart framing around the largest file we accept; beyond this it is not a receipt. */
const MAX_BODY_BYTES = PROOF_MAX_BYTES + 64 * 1024;

/** True when `origin` is this very storefront: same host (and port) as the request. */
function isSameSite(origin: string | null, host: string | null): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Reads a request body up to `limit` bytes; null once it would exceed it.
 * Content-Length is advisory (and absent on a chunked upload), so the cap is
 * enforced on the bytes that actually arrive, and the stream is cancelled the
 * moment it is passed.
 */
async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function POST(req: NextRequest) {
  const h = await headers();
  const slug = h.get("x-tenant-slug");
  if (h.get("x-surface") !== "storefront" || !slug) {
    return NextResponse.json({ error: "Not found", code: "not_found" }, { status: 404 });
  }
  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) {
    return NextResponse.json({ error: "Not found", code: "not_found" }, { status: 404 });
  }

  const { t } = createI18n(h.get("x-locale") === "ar" ? "ar" : "en");
  const refuse = (key: MessageKey, code: string, status: number) =>
    NextResponse.json({ error: t(key), code }, { status });

  if (!isSameSite(req.headers.get("origin"), req.headers.get("host"))) {
    return refuse("checkout.proofUploadFailed", "forbidden_origin", 403);
  }

  // Turn an oversized body away on its declared length when it has one…
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) return refuse("checkout.proofTooLarge", "too_large", 413);
  // …and on what actually arrives either way.
  const raw = await readCapped(req.body, MAX_BODY_BYTES);
  if (!raw) return refuse("checkout.proofTooLarge", "too_large", 413);

  let form: FormData;
  try {
    form = await new Response(raw as BodyInit, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch {
    return refuse("checkout.proofUploadFailed", "invalid_request", 400);
  }
  const file = form.get("file");
  if (!(file instanceof File)) return refuse("checkout.proofUploadFailed", "invalid_request", 400);
  const replaces = form.get("replaces");

  const result = await uploadPaymentProof(
    tenant.id,
    { bytes: new Uint8Array(await file.arrayBuffer()), declaredType: file.type },
    { ip: webFingerprint(req).ip, replaces: isUuid(replaces) ? replaces : null },
  );
  if (!result.ok) return refuse(MESSAGES[result.code], result.code, result.status);
  return NextResponse.json({ id: result.id });
}
