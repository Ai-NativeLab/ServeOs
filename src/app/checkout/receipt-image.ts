import { PROOF_MAX_BYTES } from "@/server/payments/offline/proof-limits";

/**
 * Prepares a payment receipt for upload, in the browser.
 *
 * A phone photo is routinely 5–12 MB; the hosting platform refuses any request
 * over 4.5 MB before our route ever sees it. So the image is always decoded,
 * scaled to fit, and re-encoded as JPEG here — which is also what strips the
 * photo's EXIF block (location, device) before it leaves the shopper's phone.
 * A receipt only has to be legible; 2000 px on the long edge is plenty.
 */
export const RECEIPT_MAX_BYTES = PROOF_MAX_BYTES;
export const RECEIPT_MAX_EDGE = 2000;

/** Successive attempts: largest and sharpest first. */
const EDGES = [RECEIPT_MAX_EDGE, 1600, 1280, 1024, 800];
const QUALITIES = [0.85, 0.7, 0.55];

/** The largest size with the same aspect ratio whose longer edge is ≤ `maxEdge`. */
export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** A decoded image that can be drawn at a size and encoded as JPEG at a quality. */
export type ReceiptSource = {
  width: number;
  height: number;
  encode: (width: number, height: number, quality: number) => Promise<Blob | null>;
};

/**
 * Re-encodes `source` so it fits `maxBytes`, stepping size and quality down as
 * needed. Null when even the smallest attempt is too big (or the encoder
 * yields nothing) — the caller shows a message; nothing oversize is uploaded.
 */
export async function shrinkToFit(source: ReceiptSource, maxBytes: number = RECEIPT_MAX_BYTES): Promise<Blob | null> {
  const tried = new Set<string>();
  for (const edge of EDGES) {
    const { width, height } = fitWithin(source.width, source.height, edge);
    for (const quality of QUALITIES) {
      const attempt = `${width}x${height}@${quality}`;
      if (tried.has(attempt)) continue; // a small image fits every edge: do not repeat it
      tried.add(attempt);
      const blob = await source.encode(width, height, quality);
      if (!blob) return null;
      if (blob.size <= maxBytes) return blob;
    }
  }
  return null;
}

export type PreparedReceipt =
  | { ok: true; file: File }
  | { ok: false; reason: "unreadable" | "too_large" };

/** Decode → downscale → JPEG. Browser only (canvas). */
export async function prepareReceiptImage(file: File): Promise<PreparedReceipt> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  try {
    const blob = await shrinkToFit({
      width: bitmap.width,
      height: bitmap.height,
      encode: (width, height, quality) => new Promise<Blob | null>((resolve) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return resolve(null);
        // JPEG has no transparency: a transparent PNG screenshot would turn black.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(bitmap, 0, 0, width, height);
        canvas.toBlob(resolve, "image/jpeg", quality);
      }),
    });
    if (!blob) return { ok: false, reason: "too_large" };
    const name = file.name.replace(/\.[^.]+$/, "") || "receipt";
    return { ok: true, file: new File([blob], `${name}.jpg`, { type: "image/jpeg" }) };
  } finally {
    bitmap.close();
  }
}
