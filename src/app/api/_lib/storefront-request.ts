/**
 * Guards shared by the storefront's public POST routes (payment-proof upload,
 * missed-order capture): a same-site Origin, and a body read through a byte cap.
 */
/** True when `origin` is this very storefront: same host (and port) as the request. */
export function isSameSite(origin: string | null, host: string | null): boolean {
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
export async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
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
