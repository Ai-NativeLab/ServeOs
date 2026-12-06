import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { upsertOfflineMethod } from "./methods";
import { paymentProofUploads } from "./proof.schema";
import { sniffImageType, uploadPaymentProof } from "./proof-upload";
import { PROOF_MAX_BYTES, PROOF_IP_HOURLY_LIMIT, PROOF_TENANT_HOURLY_LIMIT } from "./proof-limits";

const STORAGE = "https://proj.supabase.co";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 0]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);
const jpeg = { bytes: JPEG, declaredType: "image/jpeg" };

describe("sniffImageType", () => {
  it("recognises JPEG, PNG and WebP by their leading bytes", () => {
    expect(sniffImageType(JPEG)).toBe("image/jpeg");
    expect(sniffImageType(PNG)).toBe("image/png");
    expect(sniffImageType(WEBP)).toBe("image/webp");
  });

  it("rejects everything else, whatever it claims to be", () => {
    const text = (s: string) => new TextEncoder().encode(s);
    expect(sniffImageType(text("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"))).toBeNull();
    expect(sniffImageType(text("<!doctype html><script>alert(1)</script>"))).toBeNull();
    expect(sniffImageType(text("%PDF-1.7"))).toBeNull();
    expect(sniffImageType(text("GIF89a"))).toBeNull();
    expect(sniffImageType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x41, 0x56, 0x45]))).toBeNull(); // RIFF…WAVE
    expect(sniffImageType(new Uint8Array([]))).toBeNull();
  });
});

describe("uploadPaymentProof", () => {
  beforeEach(() => {
    vi.stubEnv("SUPABASE_URL", STORAGE);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  });
  afterEach(() => vi.unstubAllEnvs());

  async function seed(slug: string, enabled = true) {
    const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", status: "active" }).returning();
    if (enabled) await upsertOfflineMethod(t.id, { type: "vodafone_cash", label: "Vodafone Cash", payToDetail: "01000000000", enabled: true });
    return t.id;
  }
  const storageOk = () => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("{}", { status: 200 }));
  const rows = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(paymentProofUploads));

  it("stores the receipt privately under the tenant's folder and hands back an opaque id", async () => {
    const tenantId = await seed("proof-ok");
    const fetchImpl = storageOk();
    const res = await uploadPaymentProof(tenantId, jpeg, { ip: "203.0.113.9", fetchImpl });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // No URL and no path leave the server — only the row's id.
    expect(Object.keys(res).sort()).toEqual(["id", "ok"]);
    expect(res.id).toMatch(/^[0-9a-f-]{36}$/);

    const [row] = await rows(tenantId);
    expect(row).toMatchObject({ id: res.id, contentType: "image/jpeg", sizeBytes: JPEG.byteLength, ip: "203.0.113.9", orderId: null, attachedAt: null, replacedAt: null });
    expect(row.path).toMatch(new RegExp(`^${tenantId}/[0-9a-f-]{36}\\.jpg$`));

    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(`${STORAGE}/storage/v1/object/payment-proofs/${row.path}`);
    expect((init?.headers as Record<string, string>)["Content-Type"]).toBe("image/jpeg");
  });

  it("writes NO audit-chain row for an anonymous upload", async () => {
    const tenantId = await seed("proof-noaudit");
    await uploadPaymentProof(tenantId, { bytes: PNG, declaredType: "image/png" }, { ip: "203.0.113.9", fetchImpl: storageOk() });
    const events = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(events.filter((e) => e.action.startsWith("payment."))).toEqual([]);
  });

  it("refuses a file that is not really the image it claims to be — without touching storage or the ledger", async () => {
    const tenantId = await seed("proof-type");
    const fetchImpl = storageOk();
    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
    for (const upload of [
      { bytes: svg, declaredType: "image/svg+xml" },
      { bytes: svg, declaredType: "image/png" },                 // an SVG wearing a PNG label
      { bytes: PNG, declaredType: "image/jpeg" },                // a real image under the wrong label
      { bytes: new TextEncoder().encode("%PDF-1.7"), declaredType: "application/pdf" },
      { bytes: JPEG, declaredType: "application/octet-stream" },
      { bytes: JPEG, declaredType: "" },
      { bytes: new Uint8Array([]), declaredType: "image/jpeg" },
    ]) {
      expect(await uploadPaymentProof(tenantId, upload, { ip: null, fetchImpl })).toMatchObject({ ok: false, code: "unsupported_type", status: 415 });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await rows(tenantId)).toEqual([]);
  });

  it("refuses a file over the size limit", async () => {
    const tenantId = await seed("proof-size");
    const big = new Uint8Array(PROOF_MAX_BYTES + 1);
    big.set(JPEG);
    const fetchImpl = storageOk();
    expect(await uploadPaymentProof(tenantId, { bytes: big, declaredType: "image/jpeg" }, { ip: null, fetchImpl })).toMatchObject({ ok: false, code: "too_large", status: 413 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(PROOF_MAX_BYTES).toBeLessThan(4.5 * 1024 * 1024); // under the platform's request-body limit
  });

  it("is closed to a store that takes no offline payments", async () => {
    const tenantId = await seed("proof-nomethod", false);
    const fetchImpl = storageOk();
    expect(await uploadPaymentProof(tenantId, jpeg, { ip: null, fetchImpl })).toMatchObject({ ok: false, code: "not_available", status: 404 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("caps uploads per address per hour", async () => {
    const tenantId = await seed("proof-ip-cap");
    const fetchImpl = storageOk();
    for (let i = 0; i < PROOF_IP_HOURLY_LIMIT; i++) {
      expect((await uploadPaymentProof(tenantId, jpeg, { ip: "198.51.100.7", fetchImpl })).ok).toBe(true);
    }
    expect(await uploadPaymentProof(tenantId, jpeg, { ip: "198.51.100.7", fetchImpl })).toMatchObject({ ok: false, code: "rate_limited", status: 429 });
    expect(fetchImpl).toHaveBeenCalledTimes(PROOF_IP_HOURLY_LIMIT);
    // A different shopper is unaffected.
    expect((await uploadPaymentProof(tenantId, jpeg, { ip: "198.51.100.8", fetchImpl })).ok).toBe(true);
  });

  // A request with no forwarded address cannot be told apart from the next
  // one, so they share one allowance — "unknown" is a bucket, not a bypass.
  it("limits uploads that arrive with no client address at all", async () => {
    const tenantId = await seed("proof-null-ip");
    const fetchImpl = storageOk();
    for (let i = 0; i < PROOF_IP_HOURLY_LIMIT; i++) {
      expect((await uploadPaymentProof(tenantId, jpeg, { ip: null, fetchImpl })).ok).toBe(true);
    }
    expect(await uploadPaymentProof(tenantId, jpeg, { ip: null, fetchImpl })).toMatchObject({ ok: false, code: "rate_limited" });
    expect((await uploadPaymentProof(tenantId, jpeg, { ip: "198.51.100.8", fetchImpl })).ok).toBe(true);
  });

  // The check and the ledger row are one transaction under one lock: firing
  // twice the allowance at once must admit exactly the allowance.
  it("enforces the cap atomically under concurrent uploads", async () => {
    const tenantId = await seed("proof-race");
    const fetchImpl = storageOk();
    const results = await Promise.all(
      Array.from({ length: PROOF_IP_HOURLY_LIMIT * 2 }, () => uploadPaymentProof(tenantId, jpeg, { ip: "198.51.100.7", fetchImpl })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(PROOF_IP_HOURLY_LIMIT);
    expect(results.filter((r) => !r.ok && r.code === "rate_limited")).toHaveLength(PROOF_IP_HOURLY_LIMIT);
    expect(await rows(tenantId)).toHaveLength(PROOF_IP_HOURLY_LIMIT);
    expect(fetchImpl).toHaveBeenCalledTimes(PROOF_IP_HOURLY_LIMIT);
  });

  it("forgets uploads older than an hour", async () => {
    const tenantId = await seed("proof-window");
    const fetchImpl = storageOk();
    for (let i = 0; i < PROOF_IP_HOURLY_LIMIT; i++) await uploadPaymentProof(tenantId, jpeg, { ip: "198.51.100.7", fetchImpl });
    const later = new Date(Date.now() + 61 * 60_000);
    expect((await uploadPaymentProof(tenantId, jpeg, { ip: "198.51.100.7", fetchImpl, now: later })).ok).toBe(true);
  });

  it("caps a store's total uploads per hour, so rotating addresses cannot fill its storage", async () => {
    const tenantId = await seed("proof-tenant-cap");
    const fetchImpl = storageOk();
    const limits = { perIp: 10, perTenant: 2 };
    expect((await uploadPaymentProof(tenantId, jpeg, { ip: "198.51.100.1", fetchImpl, limits })).ok).toBe(true);
    expect((await uploadPaymentProof(tenantId, jpeg, { ip: "198.51.100.2", fetchImpl, limits })).ok).toBe(true);
    expect(await uploadPaymentProof(tenantId, jpeg, { ip: "198.51.100.3", fetchImpl, limits })).toMatchObject({ ok: false, code: "rate_limited", status: 429 });
    expect(PROOF_TENANT_HOURLY_LIMIT).toBeGreaterThan(PROOF_IP_HOURLY_LIMIT);
  });

  it("one store's uploads never count against another's", async () => {
    const a = await seed("proof-iso-a");
    const b = await seed("proof-iso-b");
    const fetchImpl = storageOk();
    for (let i = 0; i < PROOF_IP_HOURLY_LIMIT; i++) await uploadPaymentProof(a, jpeg, { ip: "198.51.100.7", fetchImpl });
    expect((await uploadPaymentProof(b, jpeg, { ip: "198.51.100.7", fetchImpl })).ok).toBe(true);
  });

  it("a storage failure leaves no ledger row behind and costs the shopper no allowance", async () => {
    const tenantId = await seed("proof-storage");
    const down = vi.fn(async () => new Response("boom", { status: 500 }));
    for (let i = 0; i < PROOF_IP_HOURLY_LIMIT + 2; i++) {
      expect(await uploadPaymentProof(tenantId, jpeg, { ip: "198.51.100.7", fetchImpl: down as unknown as typeof fetch })).toMatchObject({ ok: false, code: "storage_failed", status: 502 });
    }
    expect(await rows(tenantId)).toEqual([]);
    vi.stubEnv("SUPABASE_URL", "");
    expect(await uploadPaymentProof(tenantId, jpeg, { ip: null, fetchImpl: storageOk() })).toMatchObject({ ok: false, code: "not_configured", status: 501 });
    expect(await rows(tenantId)).toEqual([]);
  });

  it("marks the upload it replaces, so cleanup can delete the superseded file", async () => {
    const tenantId = await seed("proof-replace");
    const fetchImpl = storageOk();
    const first = await uploadPaymentProof(tenantId, jpeg, { ip: "203.0.113.9", fetchImpl });
    if (!first.ok) throw new Error("setup");
    const second = await uploadPaymentProof(tenantId, jpeg, { ip: "203.0.113.9", fetchImpl, replaces: first.id });
    if (!second.ok) throw new Error("setup");

    const all = await rows(tenantId);
    expect(all.find((r) => r.id === first.id)?.replacedAt).toBeInstanceOf(Date);
    expect(all.find((r) => r.id === second.id)?.replacedAt).toBeNull();
  });

  it("cannot mark another store's upload, or one already attached to an order, as replaced", async () => {
    const a = await seed("proof-replace-a");
    const b = await seed("proof-replace-b");
    const fetchImpl = storageOk();
    const theirs = await uploadPaymentProof(b, jpeg, { ip: "203.0.113.9", fetchImpl });
    const mine = await uploadPaymentProof(a, jpeg, { ip: "203.0.113.9", fetchImpl });
    if (!theirs.ok || !mine.ok) throw new Error("setup");
    await withTenant(a, (tx) => tx.update(paymentProofUploads).set({ attachedAt: new Date() }).where(eq(paymentProofUploads.id, mine.id)));

    await uploadPaymentProof(a, jpeg, { ip: "203.0.113.9", fetchImpl, replaces: theirs.id });
    await uploadPaymentProof(a, jpeg, { ip: "203.0.113.9", fetchImpl, replaces: mine.id });
    await uploadPaymentProof(a, jpeg, { ip: "203.0.113.9", fetchImpl, replaces: "not-a-uuid" });

    expect((await rows(b))[0].replacedAt).toBeNull();
    expect((await rows(a)).find((r) => r.id === mine.id)?.replacedAt).toBeNull();
  });
});

describe("payment_proof_uploads RLS", () => {
  it("isolates the ledger per tenant and fails closed with no app.tenant_id", async () => {
    const [a] = await db.insert(tenants).values({ slug: "ppu-a", name: "A", country: "EG" }).returning();
    const [b] = await db.insert(tenants).values({ slug: "ppu-b", name: "B", country: "EG" }).returning();
    await withTenant(a.id, (tx) => tx.insert(paymentProofUploads).values({ tenantId: a.id, path: `${a.id}/x.jpg`, contentType: "image/jpeg", sizeBytes: 1 }));
    expect(await withTenant(a.id, (tx) => tx.select().from(paymentProofUploads))).toHaveLength(1);
    expect(await withTenant(b.id, (tx) => tx.select().from(paymentProofUploads))).toHaveLength(0);
    expect(await db.select().from(paymentProofUploads)).toHaveLength(0);
    // A tenant cannot write a row into another tenant's ledger either.
    await expect(withTenant(b.id, (tx) => tx.insert(paymentProofUploads).values({ tenantId: a.id, path: "x", contentType: "image/jpeg", sizeBytes: 1 }))).rejects.toThrow();
  });
});
