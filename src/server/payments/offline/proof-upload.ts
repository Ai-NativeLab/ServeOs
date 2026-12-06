import { randomUUID } from "node:crypto";
import { and, count, eq, gt, isNull, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { isUuid } from "@/lib/uuid";
import { tenantOfflineMethods } from "./methods.schema";
import { paymentProofUploads, type PaymentProofUpload } from "./proof.schema";
import { storeProofObject } from "./proof-storage";
import {
  PROOF_CONTENT_TYPES, PROOF_IP_HOURLY_LIMIT, PROOF_MAX_BYTES, PROOF_TENANT_HOURLY_LIMIT, PROOF_UNATTACHED_TTL_MS,
  type ProofContentType,
} from "./proof-limits";

/**
 * Customer-uploaded payment receipts (R4).
 *
 * A shopper paying by InstaPay / wallet / bank transfer attaches a screenshot
 * of the transfer; the merchant confirms or rejects the payment from it. The
 * uploader is an ANONYMOUS storefront visitor, so every guard here assumes a
 * hostile client:
 *
 *  - the file is identified by its leading bytes, never by the content type
 *    the client sent, and only JPEG / PNG / WebP are stored (no SVG, HTML or
 *    PDF — nothing a browser would execute);
 *  - it is size-capped, below the platform's own request-body limit;
 *  - uploads are capped per client address and per store per hour, and the
 *    check and the ledger row that counts toward it are ONE transaction under
 *    a per-store advisory lock — concurrent requests cannot each see "under
 *    the limit" and all get in;
 *  - a request with no client address is not exempt: address-less uploads
 *    share one allowance;
 *  - a store with no enabled offline method accepts none at all;
 *  - the object goes to a PRIVATE bucket, and the caller gets back only the
 *    ledger row's id. No path and no URL ever reaches the browser.
 *
 * Nothing is written to the audit chain here — an anonymous visitor must not
 * be able to grow a store's hash-chained trail at will. The upload is recorded
 * in `payment_proof_uploads`, and the audit event is written when (and only
 * when) a receipt is attached to an order: `attachPaymentProof`, on
 * placeOrder's transaction.
 */

/** The image type a file's leading bytes declare, or null if it is not one we store. */
export function sniffImageType(bytes: Uint8Array): ProofContentType | null {
  const starts = (sig: number[], at = 0) => bytes.length >= at + sig.length && sig.every((b, i) => bytes[at + i] === b);
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

export type ProofUploadFailure =
  | "unsupported_type" | "too_large" | "not_available" | "rate_limited" | "not_configured" | "storage_failed";

export type ProofUploadResult =
  | { ok: true; id: string }
  | { ok: false; code: ProofUploadFailure; status: number };

const fail = (code: ProofUploadFailure, status: number): ProofUploadResult => ({ ok: false, code, status });

export type ProofUploadOptions = {
  /** The client address the proxy reported, or null when it reported none. */
  ip: string | null;
  /** The id of an earlier, not-yet-ordered upload this one supersedes. */
  replaces?: string | null;
  /** Test seams. */
  fetchImpl?: typeof fetch;
  now?: Date;
  limits?: { perIp: number; perTenant: number };
};

/**
 * Validates, rate-limits and stores one receipt image for a store, returning
 * the id checkout sends with the order.
 */
export async function uploadPaymentProof(
  tenantId: string,
  upload: { bytes: Uint8Array; declaredType: string },
  opts: ProofUploadOptions,
): Promise<ProofUploadResult> {
  const { bytes } = upload;
  const now = opts.now ?? new Date();
  const limits = opts.limits ?? { perIp: PROOF_IP_HOURLY_LIMIT, perTenant: PROOF_TENANT_HOURLY_LIMIT };

  if (bytes.byteLength > PROOF_MAX_BYTES) return fail("too_large", 413);
  const contentType = sniffImageType(bytes);
  // The declared type must be the real one: a mismatch is either a broken
  // client or a disguise, and neither is a receipt.
  if (!contentType || contentType !== upload.declaredType) return fail("unsupported_type", 415);

  const id = randomUUID();
  const path = `${tenantId}/${id}.${PROOF_CONTENT_TYPES[contentType]}`;
  const since = new Date(now.getTime() - 60 * 60_000);

  // Reserve first: the limit check and the row that counts toward it commit
  // together, serialised per store. The upload itself happens after, outside
  // the transaction, so a slow storage call never holds the lock.
  const gate = await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`payment_proof_upload:${tenantId}`}, 0))`);

    const [method] = await tx.select({ id: tenantOfflineMethods.id }).from(tenantOfflineMethods)
      .where(eq(tenantOfflineMethods.enabled, true)).limit(1);
    if (!method) return "not_available" as const;

    const recent = gt(paymentProofUploads.createdAt, since);
    const [all] = await tx.select({ n: count() }).from(paymentProofUploads).where(recent);
    if ((all?.n ?? 0) >= limits.perTenant) return "rate_limited" as const;
    // IS NOT DISTINCT FROM: a null address is a bucket of its own, not a bypass.
    const [mine] = await tx.select({ n: count() }).from(paymentProofUploads)
      .where(and(recent, sql`${paymentProofUploads.ip} IS NOT DISTINCT FROM ${opts.ip}`));
    if ((mine?.n ?? 0) >= limits.perIp) return "rate_limited" as const;

    await tx.insert(paymentProofUploads).values({
      id, tenantId, path, contentType, sizeBytes: bytes.byteLength, ip: opts.ip,
      ...(opts.now ? { createdAt: opts.now } : {}),
    });
    if (isUuid(opts.replaces)) {
      // The shopper picked a different image: the earlier file is now garbage.
      // Only a not-yet-ordered upload of this same store can be superseded.
      await tx.update(paymentProofUploads).set({ replacedAt: now })
        .where(and(eq(paymentProofUploads.id, opts.replaces), isNull(paymentProofUploads.orderId), isNull(paymentProofUploads.attachedAt)));
    }
    return "ok" as const;
  });
  if (gate === "not_available") return fail("not_available", 404);
  if (gate === "rate_limited") return fail("rate_limited", 429);

  const stored = await storeProofObject(path, bytes, contentType, opts.fetchImpl);
  if (stored !== "ok") {
    // Nothing was stored, so the reservation is released — a storage outage
    // must not eat a shopper's allowance.
    await withTenant(tenantId, (tx) => tx.delete(paymentProofUploads).where(eq(paymentProofUploads.id, id)));
    return stored === "not_configured" ? fail("not_configured", 501) : fail("storage_failed", 502);
  }
  return { ok: true, id };
}

/**
 * The receipt an order may claim, or null: this store's (RLS), not yet
 * attached to any order, not superseded, and uploaded within the last day.
 * Locks the row, so two orders racing for one receipt cannot both get it.
 */
export async function findClaimableProof(tx: Tx, proofId: string | null | undefined, now: Date = new Date()): Promise<PaymentProofUpload | null> {
  if (!isUuid(proofId)) return null;
  const [row] = await tx.select().from(paymentProofUploads)
    .where(and(
      eq(paymentProofUploads.id, proofId),
      isNull(paymentProofUploads.orderId),
      isNull(paymentProofUploads.replacedAt),
      gt(paymentProofUploads.createdAt, new Date(now.getTime() - PROOF_UNATTACHED_TTL_MS)),
    ))
    .limit(1)
    .for("update");
  return row ?? null;
}

/** Marks a claimed receipt as belonging to `orderId`. Caller records the audit event. */
export async function markProofAttached(tx: Tx, proofId: string, orderId: string, now: Date = new Date()): Promise<void> {
  await tx.update(paymentProofUploads).set({ orderId, attachedAt: now }).where(eq(paymentProofUploads.id, proofId));
}
