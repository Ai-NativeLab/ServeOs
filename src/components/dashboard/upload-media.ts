/**
 * The one client-side path to `/api/media-upload` — shared by the single-image
 * field (ImageInput) and the product gallery manager, so both apply the same
 * limits and read the same error shapes.
 */
export type MediaUploadType = "product" | "category" | "banner" | "logo" | "cover";

export const MEDIA_MAX_BYTES = 5 * 1024 * 1024; // keep in sync with the /api/media-upload route
export const MEDIA_ACCEPTED_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

/** Resolves to the public URL, or throws an Error with a message fit for a toast. */
export async function uploadMediaImage(file: File, type: MediaUploadType): Promise<string> {
  if (!MEDIA_ACCEPTED_TYPES.includes(file.type)) {
    throw new Error("Unsupported image format (use JPG, PNG, WebP, or GIF)");
  }
  if (file.size > MEDIA_MAX_BYTES) {
    throw new Error("Image is too large (max 5 MB). Please compress or resize it first.");
  }
  const form = new FormData();
  form.set("type", type);
  form.set("file", file);
  const res = await fetch("/api/media-upload", { method: "POST", body: form });

  // The server returns JSON, but proxies/limits can return plain text (e.g. a 413),
  // so parse defensively rather than assuming JSON.
  const raw = await res.text();
  let data: { url?: string; error?: string } = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { error: res.status === 413 ? "Image is too large to upload" : `Upload failed (${res.status})` };
  }

  if (!res.ok || !data.url) {
    if (res.status === 501 || res.status === 503 || data.error?.toLowerCase().includes("not configured")) {
      throw new Error(`${data.error ?? "Image storage is not configured"}. Paste an image URL below instead.`);
    }
    throw new Error(data.error ?? `Upload failed (${res.status})`);
  }
  return data.url;
}
