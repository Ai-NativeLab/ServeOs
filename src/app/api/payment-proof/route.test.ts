import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  headers: new Map<string, string>(),
  tenant: { id: "t-1", slug: "roma", status: "active" } as { id: string; slug: string; status: string } | null,
  servable: true,
  upload: vi.fn(),
}));

vi.mock("next/headers", () => ({
  headers: async () => ({ get: (k: string) => state.headers.get(k) ?? null }),
}));
vi.mock("@/server/tenancy", () => ({
  getTenantBySlug: vi.fn(async () => state.tenant),
  isTenantServable: vi.fn(() => state.servable),
}));
vi.mock("@/server/payments/offline/proof-upload", () => ({
  uploadPaymentProof: (...args: unknown[]) => state.upload(...args),
}));

import { POST } from "./route";
import { PROOF_MAX_BYTES } from "@/server/payments/offline/proof-limits";

const HOST = "roma.serveos.tech";
const ORIGIN = `https://${HOST}`;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const receipt = (bytes: Uint8Array = JPEG) => new File([bytes as BlobPart], "receipt.jpg", { type: "image/jpeg" });

function form(file?: File, fields: Record<string, string> = {}) {
  const body = new FormData();
  if (file) body.append("file", file);
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return body;
}
function request(body: BodyInit | null, headers: Record<string, string> = {}) {
  return new NextRequest(`${ORIGIN}/api/payment-proof`, {
    method: "POST", body,
    headers: { host: HOST, origin: ORIGIN, "x-forwarded-for": "203.0.113.9", ...headers },
    // Node needs this to send a stream body.
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as unknown as ConstructorParameters<typeof NextRequest>[1]);
}

beforeEach(() => {
  state.headers = new Map([["x-surface", "storefront"], ["x-tenant-slug", "roma"], ["x-locale", "en"]]);
  state.tenant = { id: "t-1", slug: "roma", status: "active" };
  state.servable = true;
  state.upload.mockReset();
  state.upload.mockResolvedValue({ ok: true, id: "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a" });
});

describe("POST /api/payment-proof", () => {
  it("stores the receipt for the store the HOST names and returns only its id", async () => {
    const res = await POST(request(form(receipt())));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a" });
    const [tenantId, upload, opts] = state.upload.mock.calls[0];
    expect(tenantId).toBe("t-1");
    expect(upload.declaredType).toBe("image/jpeg");
    expect([...upload.bytes]).toEqual([...JPEG]);
    // The client address reaches the service — it is what the hourly cap counts.
    expect(opts.ip).toBe("203.0.113.9");
    expect(opts.replaces).toBeNull();
  });

  it("passes on the id of the upload this one replaces", async () => {
    await POST(request(form(receipt(), { replaces: "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b" })));
    expect(state.upload.mock.calls[0][2].replaces).toBe("0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b");
  });

  it("limits a request that carries no client address, rather than exempting it", async () => {
    const req = new NextRequest(`${ORIGIN}/api/payment-proof`, { method: "POST", body: form(receipt()), headers: { host: HOST, origin: ORIGIN } });
    await POST(req);
    expect(state.upload.mock.calls[0][2].ip).toBeNull();
  });

  it("is not reachable off the storefront surface, or for an unknown or unservable store", async () => {
    state.headers.set("x-surface", "dashboard");
    expect((await POST(request(form(receipt())))).status).toBe(404);
    state.headers.set("x-surface", "storefront");
    state.tenant = null;
    expect((await POST(request(form(receipt())))).status).toBe(404);
    state.tenant = { id: "t-1", slug: "roma", status: "suspended" };
    state.servable = false;
    expect((await POST(request(form(receipt())))).status).toBe(404);
    expect(state.upload).not.toHaveBeenCalled();
  });

  describe("same-site Origin", () => {
    it.each([
      ["no Origin header at all (a script, not a page)", {}],
      ["another site", { origin: "https://evil.example" }],
      ["another store on the platform", { origin: "https://other.serveos.tech" }],
      ["a look-alike host", { origin: `https://${HOST}.evil.example` }],
      ["the literal string null (sandboxed frame)", { origin: "null" }],
      ["garbage", { origin: "not a url" }],
    ])("refuses %s", async (_name, extra) => {
      const headers: Record<string, string> = { host: HOST, "x-forwarded-for": "203.0.113.9", ...extra };
      const res = await POST(new NextRequest(`${ORIGIN}/api/payment-proof`, { method: "POST", body: form(receipt()), headers }));
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("forbidden_origin");
      expect(state.upload).not.toHaveBeenCalled();
    });

    it("accepts the storefront's own origin whatever the scheme and port", async () => {
      const res = await POST(new NextRequest("http://roma.serveos.localhost:3000/api/payment-proof", {
        method: "POST", body: form(receipt()),
        headers: { host: "roma.serveos.localhost:3000", origin: "http://roma.serveos.localhost:3000" },
      }));
      expect(res.status).toBe(200);
    });
  });

  describe("body size", () => {
    it("refuses a declared length larger than a receipt could be, before reading the body", async () => {
      const res = await POST(request(form(receipt()), { "content-length": String(50 * 1024 * 1024) }));
      expect(res.status).toBe(413);
      expect((await res.json()).code).toBe("too_large");
      expect(state.upload).not.toHaveBeenCalled();
    });

    it("stops reading a body with NO Content-Length once it passes the cap", async () => {
      // A chunked upload that never says how big it is: 64 KB at a time, forever.
      let sent = 0;
      const endless = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 64 * 1024;
          controller.enqueue(new Uint8Array(64 * 1024));
        },
      });
      const res = await POST(request(endless, { "content-type": "multipart/form-data; boundary=x" }));
      expect(res.status).toBe(413);
      expect((await res.json()).code).toBe("too_large");
      // It gave up near the cap instead of buffering whatever arrives.
      expect(sent).toBeLessThan(PROOF_MAX_BYTES + 1024 * 1024);
      expect(state.upload).not.toHaveBeenCalled();
    });

    it("accepts a body with no Content-Length that fits", async () => {
      const whole = new Uint8Array(await new Response(form(receipt())).arrayBuffer());
      const contentType = new Response(form(receipt())).headers.get("content-type")!;
      // Re-frame the same multipart bytes under the boundary we announce.
      const boundary = /boundary=(.+)$/.exec(contentType)![1];
      const text = new TextDecoder("latin1").decode(whole);
      const original = /^--(\S+)/.exec(text)![1];
      const reframed = new TextEncoder().encode(text.split(original).join(boundary));
      const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(reframed); c.close(); } });
      const res = await POST(request(stream, { "content-type": contentType }));
      expect(res.status).toBe(200);
      expect(state.upload).toHaveBeenCalledTimes(1);
    });
  });

  it("answers 400 when the body is not a form or carries no file", async () => {
    expect((await POST(request(form()))).status).toBe(400);
    expect((await POST(request("not multipart", { "content-type": "text/plain" }))).status).toBe(400);
    expect(state.upload).not.toHaveBeenCalled();
  });

  it.each([
    ["unsupported_type", 415, /JPG, PNG or WebP/],
    ["too_large", 413, /too large/i],
    ["rate_limited", 429, /too many/i],
    ["not_available", 404, /.+/],
    ["storage_failed", 502, /.+/],
    ["not_configured", 501, /.+/],
  ] as const)("passes the service's %s refusal on with a message the shopper can read", async (code, status, message) => {
    state.upload.mockResolvedValue({ ok: false, code, status });
    const res = await POST(request(form(receipt())));
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.code).toBe(code);
    expect(body.error).toMatch(message);
  });

  it("answers an Arabic shopper in Arabic", async () => {
    state.headers.set("x-locale", "ar");
    state.upload.mockResolvedValue({ ok: false, code: "too_large", status: 413 });
    const body = await (await POST(request(form(receipt())))).json();
    expect(body.error).toMatch(/[؀-ۿ]/);
    expect(body.error).not.toMatch(/[A-Za-z]{3,}/);
  });
});
