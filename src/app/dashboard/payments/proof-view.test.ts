import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { proofView, resolveProofViews } from "./proof-view";

const STORAGE = "https://proj.supabase.co";
const T = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a";
const PATH = `${T}/0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b.jpg`;
const SIGNED = `${STORAGE}/storage/v1/object/sign/payment-proofs/${PATH}?token=abc`;

describe("proofView", () => {
  it("shows a stored receipt as an image, through its signed URL", () => {
    expect(proofView({ path: PATH, signedUrl: SIGNED, legacyUrl: null })).toEqual({ kind: "image", url: SIGNED });
  });

  it("says so when a receipt exists but could not be signed, instead of pretending there is none", () => {
    expect(proofView({ path: PATH, signedUrl: null, legacyUrl: null })).toEqual({ kind: "unavailable" });
  });

  it("never embeds an old free-text link as an image — it stays a link the merchant chooses to open", () => {
    expect(proofView({ path: null, signedUrl: null, legacyUrl: "https://example.com/receipt.png" }))
      .toEqual({ kind: "link", url: "https://example.com/receipt.png" });
  });

  it("shows nothing for a missing or unsafe value", () => {
    expect(proofView({ path: null, signedUrl: null, legacyUrl: null })).toEqual({ kind: "none" });
    expect(proofView({ path: null, signedUrl: null, legacyUrl: "javascript:alert(1)" })).toEqual({ kind: "none" });
    expect(proofView({ path: null, signedUrl: null, legacyUrl: "data:image/png;base64,AAAA" })).toEqual({ kind: "none" });
  });
});

describe("resolveProofViews", () => {
  beforeEach(() => {
    vi.stubEnv("SUPABASE_URL", STORAGE);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  });
  afterEach(() => vi.unstubAllEnvs());

  const order = (id: string, paymentProofPath: string | null, paymentProofUrl: string | null = null) => ({ id, paymentProofPath, paymentProofUrl });

  it("mints a signed URL per receipt at view time, for the viewer's own tenant only", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ signedURL: `/object/sign/payment-proofs/${PATH}?token=abc` }), { status: 200 });
    }) as unknown as typeof fetch;

    const other = "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c";
    const views = await resolveProofViews(T, [
      order("o-1", PATH),
      order("o-2", null),
      order("o-3", `${other}/x.jpg`),                       // a path outside this tenant's folder: never signed
      order("o-4", null, "https://example.com/old.png"),
    ], fetchImpl);

    expect(views.get("o-1")).toEqual({ kind: "image", url: SIGNED });
    expect(views.get("o-2")).toEqual({ kind: "none" });
    expect(views.get("o-3")).toEqual({ kind: "unavailable" });
    expect(views.get("o-4")).toEqual({ kind: "link", url: "https://example.com/old.png" });
    expect(calls).toEqual([`${STORAGE}/storage/v1/object/sign/payment-proofs/${PATH}`]);
  });
});

describe("the payments queue page", () => {
  const src = readFileSync("src/app/dashboard/payments/page.tsx", "utf8");

  it("resolves receipts only after the payments permission check", () => {
    const gate = src.indexOf("requirePaymentsPermission()");
    const resolve = src.indexOf("resolveProofViews(");
    expect(gate).toBeGreaterThan(-1);
    expect(resolve).toBeGreaterThan(gate);
  });

  it("never renders the stored path or a public storage URL", () => {
    expect(src).not.toMatch(/paymentProofPath\s*\}/);          // not interpolated into markup
    expect(src).not.toContain("/object/public/");
  });
});
