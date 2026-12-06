import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  PROOF_BUCKET, PROOF_SIGNED_URL_TTL_SECONDS, storeProofObject, signedProofUrl, deleteProofObjects,
} from "./proof-storage";
import { PROOF_MAX_BYTES } from "./proof-limits";

const STORAGE = "https://proj.supabase.co";
const T = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a";
const PATH = `${T}/0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b.jpg`;
const BYTES = new Uint8Array([0xff, 0xd8, 0xff]);

type Call = { url: string; init: RequestInit };
function fakeFetch(...responses: Array<Response | Error>) {
  const calls: Call[] = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.shift() ?? new Response("{}", { status: 200 });
    if (next instanceof Error) throw next;
    return next;
  });
  return { impl: impl as unknown as typeof fetch, calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const headers = (c: Call) => c.init.headers as Record<string, string>;

beforeEach(() => {
  vi.stubEnv("SUPABASE_URL", `${STORAGE}/`);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
});
afterEach(() => vi.unstubAllEnvs());

describe("the receipts bucket", () => {
  it("is its own private bucket, not the public media one", () => {
    expect(PROOF_BUCKET).toBe("payment-proofs");
    expect(PROOF_BUCKET).not.toBe("media");
  });
});

describe("storeProofObject", () => {
  it("writes the object to the private bucket with the service key and no public caching", async () => {
    const f = fakeFetch(json(200, { Key: "x" }));
    expect(await storeProofObject(PATH, BYTES, "image/jpeg", f.impl)).toBe("ok");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe(`${STORAGE}/storage/v1/object/payment-proofs/${PATH}`);
    expect(f.calls[0].url).not.toContain("/public/");
    expect(f.calls[0].init.method).toBe("POST");
    expect(headers(f.calls[0])).toMatchObject({
      Authorization: "Bearer service-key", "Content-Type": "image/jpeg", "x-upsert": "false", "cache-control": "no-store",
    });
  });

  it("creates the bucket — private, size- and type-limited — the first time it is missing, then retries", async () => {
    const f = fakeFetch(
      json(400, { statusCode: "404", error: "Bucket not found", message: "Bucket not found" }),
      json(200, { name: "payment-proofs" }),
      json(200, { Key: "x" }),
    );
    expect(await storeProofObject(PATH, BYTES, "image/jpeg", f.impl)).toBe("ok");
    expect(f.calls.map((c) => c.url)).toEqual([
      `${STORAGE}/storage/v1/object/payment-proofs/${PATH}`,
      `${STORAGE}/storage/v1/bucket`,
      `${STORAGE}/storage/v1/object/payment-proofs/${PATH}`,
    ]);
    expect(JSON.parse(String(f.calls[1].init.body))).toEqual({
      id: "payment-proofs", name: "payment-proofs", public: false,
      file_size_limit: PROOF_MAX_BYTES, allowed_mime_types: ["image/jpeg", "image/png", "image/webp"],
    });
  });

  it("gives up after one retry rather than looping when the bucket cannot be made", async () => {
    const notFound = () => json(404, { message: "Bucket not found" });
    const f = fakeFetch(notFound(), json(403, { message: "not allowed" }), notFound());
    expect(await storeProofObject(PATH, BYTES, "image/jpeg", f.impl)).toBe("storage_failed");
    expect(f.calls.length).toBeLessThanOrEqual(3);
  });

  it("reports a storage error and a network failure as storage_failed", async () => {
    expect(await storeProofObject(PATH, BYTES, "image/jpeg", fakeFetch(json(500, {})).impl)).toBe("storage_failed");
    expect(await storeProofObject(PATH, BYTES, "image/jpeg", fakeFetch(new Error("ECONNRESET")).impl)).toBe("storage_failed");
  });

  it("reports missing configuration without calling out", async () => {
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    const f = fakeFetch();
    expect(await storeProofObject(PATH, BYTES, "image/jpeg", f.impl)).toBe("not_configured");
    expect(f.calls).toHaveLength(0);
  });
});

describe("signedProofUrl", () => {
  it("asks storage for a short-lived signed URL and returns it absolute", async () => {
    const f = fakeFetch(json(200, { signedURL: `/object/sign/payment-proofs/${PATH}?token=abc` }));
    expect(await signedProofUrl(T, PATH, f.impl)).toBe(`${STORAGE}/storage/v1/object/sign/payment-proofs/${PATH}?token=abc`);
    expect(f.calls[0].url).toBe(`${STORAGE}/storage/v1/object/sign/payment-proofs/${PATH}`);
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({ expiresIn: PROOF_SIGNED_URL_TTL_SECONDS });
    expect(PROOF_SIGNED_URL_TTL_SECONDS).toBeLessThanOrEqual(10 * 60);
  });

  it("will not sign a path outside the asking tenant's folder", async () => {
    const f = fakeFetch();
    const other = "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c";
    expect(await signedProofUrl(other, PATH, f.impl)).toBeNull();
    expect(await signedProofUrl(T, `${T}/../${other}/x.jpg`, f.impl)).toBeNull();
    expect(await signedProofUrl(T, `/${PATH}`, f.impl)).toBeNull();
    expect(f.calls).toHaveLength(0);
  });

  it("is null when storage refuses, fails, or is not configured", async () => {
    expect(await signedProofUrl(T, PATH, fakeFetch(json(404, {})).impl)).toBeNull();
    expect(await signedProofUrl(T, PATH, fakeFetch(json(200, {})).impl)).toBeNull();
    expect(await signedProofUrl(T, PATH, fakeFetch(new Error("down")).impl)).toBeNull();
    vi.stubEnv("SUPABASE_URL", "");
    expect(await signedProofUrl(T, PATH, fakeFetch().impl)).toBeNull();
  });
});

describe("deleteProofObjects", () => {
  it("deletes the named objects from the private bucket in one call", async () => {
    const f = fakeFetch(json(200, []));
    expect(await deleteProofObjects([PATH, `${T}/x.png`], f.impl)).toBe(true);
    expect(f.calls[0].url).toBe(`${STORAGE}/storage/v1/object/payment-proofs`);
    expect(f.calls[0].init.method).toBe("DELETE");
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({ prefixes: [PATH, `${T}/x.png`] });
  });

  it("does nothing for an empty list and reports failure honestly", async () => {
    const none = fakeFetch();
    expect(await deleteProofObjects([], none.impl)).toBe(true);
    expect(none.calls).toHaveLength(0);
    expect(await deleteProofObjects([PATH], fakeFetch(json(500, {})).impl)).toBe(false);
    expect(await deleteProofObjects([PATH], fakeFetch(new Error("down")).impl)).toBe(false);
  });
});
