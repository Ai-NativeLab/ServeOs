import { PROOF_CONTENT_TYPES, PROOF_MAX_BYTES } from "./proof-limits";

/**
 * Object storage for payment receipts: a PRIVATE bucket of its own.
 *
 * A receipt shows names, account numbers and balances — personal data — so,
 * like prescriptions, it never lives in the public `media` bucket and never
 * has a public URL. The order stores the object's PATH; a member of staff
 * looking at the payments queue is handed a signed URL that expires in
 * minutes, minted per view.
 *
 * The bucket is created from code the first time a write finds it missing
 * (private, with the same size and type limits the upload enforces), so a new
 * environment needs no manual step — but it is also listed in the environment
 * setup docs, because that self-heal has only been exercised against a
 * stand-in for the storage API, never a live project.
 */
export const PROOF_BUCKET = "payment-proofs";
export const PROOF_SIGNED_URL_TTL_SECONDS = 5 * 60;

function storageConfig(): { url: string; key: string } | null {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? { url, key } : null;
}

async function isBucketMissing(res: Response): Promise<boolean> {
  if (res.ok) return false;
  // The storage API answers a missing bucket as 404, or as 400 with
  // `statusCode: "404"` in the body, depending on its version.
  const body = await res.clone().text().catch(() => "");
  return /bucket not found/i.test(body);
}

async function ensureProofBucket(cfg: { url: string; key: string }, doFetch: typeof fetch): Promise<boolean> {
  const res = await doFetch(`${cfg.url}/storage/v1/bucket`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      id: PROOF_BUCKET,
      name: PROOF_BUCKET,
      public: false,
      file_size_limit: PROOF_MAX_BYTES,
      allowed_mime_types: Object.keys(PROOF_CONTENT_TYPES),
    }),
  });
  // 409: another request created it between our write and this call.
  return res.ok || res.status === 409;
}

export type StoreProofResult = "ok" | "not_configured" | "storage_failed";

/** Writes one receipt object. `contentType` is the sniffed type, never the client's header. */
export async function storeProofObject(
  path: string,
  bytes: Uint8Array,
  contentType: string,
  fetchImpl: typeof fetch = fetch,
): Promise<StoreProofResult> {
  const cfg = storageConfig();
  if (!cfg) return "not_configured";
  const put = () => fetchImpl(`${cfg.url}/storage/v1/object/${PROOF_BUCKET}/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.key}`,
      "Content-Type": contentType,
      "x-upsert": "false",
      // Personal data: no shared or CDN caching.
      "cache-control": "no-store",
    },
    body: bytes as BodyInit,
  });
  try {
    let res = await put();
    if (await isBucketMissing(res)) {
      if (!(await ensureProofBucket(cfg, fetchImpl))) return "storage_failed";
      res = await put();
    }
    return res.ok ? "ok" : "storage_failed";
  } catch {
    return "storage_failed";
  }
}

/**
 * A short-lived signed URL for one receipt, for the tenant that owns it.
 *
 * `tenantId` is the caller's own (from the dashboard session), and the path
 * must sit in that tenant's folder — the path comes from a row RLS already
 * scoped, so this is a second lock on the same door, not the only one.
 */
export async function signedProofUrl(
  tenantId: string,
  path: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  if (!path.startsWith(`${tenantId}/`) || path.includes("..")) return null;
  const cfg = storageConfig();
  if (!cfg) return null;
  try {
    const res = await fetchImpl(`${cfg.url}/storage/v1/object/sign/${PROOF_BUCKET}/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expiresIn: PROOF_SIGNED_URL_TTL_SECONDS }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { signedURL?: string };
    return json.signedURL ? `${cfg.url}/storage/v1${json.signedURL}` : null;
  } catch {
    return null;
  }
}

/** Deletes receipt objects. True when storage confirmed (or there was nothing to delete). */
export async function deleteProofObjects(paths: string[], fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (paths.length === 0) return true;
  const cfg = storageConfig();
  if (!cfg) return false;
  try {
    const res = await fetchImpl(`${cfg.url}/storage/v1/object/${PROOF_BUCKET}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${cfg.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prefixes: paths }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
