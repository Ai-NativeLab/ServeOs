import { describe, it, expect, vi } from "vitest";
import { fitWithin, shrinkToFit, RECEIPT_MAX_BYTES, RECEIPT_MAX_EDGE } from "./receipt-image";
import { PROOF_MAX_BYTES } from "@/server/payments/offline/proof-limits";

/** A fake image whose encoded size is a function of pixels × quality. Only
 *  `size` is read, so nothing that large is ever actually allocated. */
function source(width: number, height: number, bytesPerPixel = 1) {
  const encode = vi.fn(async (w: number, h: number, quality: number) =>
    ({ size: Math.round(w * h * bytesPerPixel * quality), type: "image/jpeg" }) as Blob);
  return { width, height, encode };
}

describe("fitWithin", () => {
  it("leaves an image that already fits alone", () => {
    expect(fitWithin(800, 600, 2000)).toEqual({ width: 800, height: 600 });
  });

  it("scales the longer edge down to the limit, keeping the aspect ratio", () => {
    expect(fitWithin(4000, 3000, 2000)).toEqual({ width: 2000, height: 1500 });
    expect(fitWithin(3000, 4000, 2000)).toEqual({ width: 1500, height: 2000 });
    // A long phone screenshot.
    expect(fitWithin(1170, 8000, 2000)).toEqual({ width: 293, height: 2000 });
  });

  it("never rounds a side down to nothing", () => {
    expect(fitWithin(10000, 3, 2000).height).toBeGreaterThanOrEqual(1);
  });
});

describe("shrinkToFit", () => {
  it("promises the server nothing it will refuse", () => {
    expect(RECEIPT_MAX_BYTES).toBe(PROOF_MAX_BYTES);
    expect(RECEIPT_MAX_BYTES).toBeLessThan(4.5 * 1024 * 1024);
  });

  it("re-encodes even a small image — that is what strips its EXIF data", async () => {
    const img = source(400, 300);
    const out = await shrinkToFit(img);
    expect(out).not.toBeNull();
    expect(img.encode).toHaveBeenCalledTimes(1);
    expect(img.encode).toHaveBeenCalledWith(400, 300, expect.any(Number));
  });

  it("downscales a 12-megapixel photo to the edge limit on the first try", async () => {
    const img = source(4032, 3024);
    const out = await shrinkToFit(img);
    expect(out!.size).toBeLessThanOrEqual(RECEIPT_MAX_BYTES);
    const [w, h] = img.encode.mock.calls[0];
    expect(Math.max(w, h)).toBe(RECEIPT_MAX_EDGE);
  });

  it("steps quality and size down until the result fits", async () => {
    const img = source(4000, 4000, 3); // dense: 2000×2000×3×0.85 ≈ 10 MB at first
    const out = await shrinkToFit(img);
    expect(out).not.toBeNull();
    expect(out!.size).toBeLessThanOrEqual(RECEIPT_MAX_BYTES);
    expect(img.encode.mock.calls.length).toBeGreaterThan(1);
  });

  it("gives up — returning null, not an oversize file — when nothing fits", async () => {
    const img = source(4000, 4000, 1000);
    expect(await shrinkToFit(img)).toBeNull();
  });

  it("treats an encoder that produces nothing as a failure", async () => {
    const img = { width: 100, height: 100, encode: vi.fn(async () => null) };
    expect(await shrinkToFit(img)).toBeNull();
  });
});
