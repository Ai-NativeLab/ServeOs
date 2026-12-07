import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

// (Harness copied from pos-main.sale-payload.test.ts.) Split out of pos-main.test.ts, which fakes `./_offline/db` so it can run
// without the native better-sqlite3 binding. These tests cannot: what they pin
// is the event body `recordSale` actually WRITES to the SQLite log, so the
// offline store here is the real one, in a throwaway userData directory. Only
// the Electron runtime is mocked; safeStorage reports encryption unavailable.
const hoisted = vi.hoisted(() => ({ userDataDir: "" }));
vi.mock("electron", () => ({
  app: {
    getPath: () => hoisted.userDataDir,
    isPackaged: true,
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));

// Static import is safe: vitest hoists the vi.mock factory above it, and
// PosMain only reaches for electron inside its constructor.
import { PosMain } from "./pos-main";

const BACKEND_A = "https://backend-a.test";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Queues one response per call, in order. */
function stubFetch(...responses: Response[]): ReturnType<typeof vi.fn> {
  const fn = vi.fn();
  for (const res of responses) fn.mockResolvedValueOnce(res);
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

async function signedInPos(baseUrl: string) {
  process.env.POS_API_URL = baseUrl;
  const pos = new PosMain();
  stubFetch(
    jsonResponse(200, {
      deviceToken: "device-token-for-" + baseUrl,
      tenantId: "tenant-1",
      branchId: "branch-1",
      branchName: "Main Branch",
    }),
  );
  await pos.pair("ABCD1234");
  // One success-path stub, for the login itself. Everything sign-in fires
  // afterwards — the engine's connectivity probe, the drawer adoption — gets
  // no queued response and swallows its own failure.
  stubFetch(
    jsonResponse(200, { cashierToken: "cashier-token", userId: "user-1", name: "Nadia", permissions: ["pos:sell"] }),
  );
  await pos.signInCashier("cashier@example.com", "pw123456");
  // The probe above is fired with `void`, not awaited: let it settle before
  // the fetch mock is swapped, so it cannot land on the next test's stub.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return pos;
}

beforeEach(() => {
  hoisted.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pos-main-sale-test-"));
});

afterEach(() => {
  fs.rmSync(hoisted.userDataDir, { recursive: true, force: true });
  delete process.env.POS_API_URL;
  vi.restoreAllMocks();
});

import { createHash } from "node:crypto";

// Review #1 and #3 at the till: an online till claims a coupon's use from the
// server before the sale; an offline till applies a code only while its
// cached remaining uses allow, and spends one locally with each sale.

const hash = (tenantId: string, code: string) => createHash("sha256").update(`${tenantId}:${code}`).digest("hex");

const RULE = {
  nameEn: "Ten off", nameAr: "", type: "fixed", value: "10", buyQuantity: null, getQuantity: null,
  productIds: null, getProductIds: null, branchIds: null, channels: ["pos"], minSubtotal: null,
  startsAt: null, endsAt: null, schedule: null, status: "active", perCustomerLimit: null, cashierMayApply: false,
};

function appendedSales(): Record<string, unknown>[] {
  const db = new Database(path.join(hoisted.userDataDir, "pos.db"), { readonly: true });
  try {
    const rows = db.prepare("SELECT payload FROM local_events WHERE type = 'sale.recorded' ORDER BY seq ASC").all() as { payload: string }[];
    return rows.map((r) => JSON.parse(r.payload) as Record<string, unknown>);
  } finally {
    db.close();
  }
}

async function withCachedCatalog(pos: PosMain, extra: Record<string, unknown> = {}) {
  stubFetch(jsonResponse(200, {
    menu: { categories: [{ id: "cat-1", nameEn: "All", nameAr: "الكل", products: [{ id: "prod-1", nameEn: "Flat white", nameAr: "ف", effectivePrice: 100, variants: [], modifierGroups: [] }] }] },
    pricing: { vatRate: 14, serviceChargeRate: 0, pricesIncludeVat: false },
    shiftPolicy: {}, catalogVersion: 1, syncedAt: new Date().toISOString(),
    ...extra,
  }));
  await pos.getMenu();
}

const couponSale = (promotionId: string, extra: Record<string, unknown> = {}) => ({
  lines: [{ productId: "prod-1", quantity: 1, selectedOptionIds: [] }],
  expectedTotal: 90,
  payments: [{ clientPaymentId: crypto.randomUUID(), method: "card" as const, amount: 90 }],
  couponCode: "TWOUSES",
  appliedPromotions: [{ promotionId, code: "TWOUSES", nameEn: "Ten off", nameAr: "", type: "fixed", lineAmounts: [10], lineDiscount: 10, deliveryDiscount: 0 }],
  ...extra,
});

describe("applying a coupon at the till", () => {
  it("online: the server's refusal stands — a used-up code is not applied", async () => {
    const pos = await signedInPos(BACKEND_A);
    await withCachedCatalog(pos);
    const fetchFn = stubFetch(jsonResponse(409, { code: "coupon_exhausted", error: "That code has already been used up." }));
    const res = await pos.applyCoupon("oneuse10");
    expect(res).toMatchObject({ ok: false, reason: "exhausted" });
    expect(String(fetchFn.mock.calls[0][0])).toBe(`${BACKEND_A}/api/pos/v1/promotions/claim`);
    expect(JSON.parse(String((fetchFn.mock.calls[0][1] as RequestInit).body))).toEqual({ code: "ONEUSE10" });
  });

  it("online: a claimed code comes back with its claim, and the claim rides the sale", async () => {
    const pos = await signedInPos(BACKEND_A);
    await withCachedCatalog(pos);
    const claimId = "00000000-0000-4000-8000-00000000c1a1";
    stubFetch(jsonResponse(200, { claimId, expiresAt: new Date(Date.now() + 600_000).toISOString(), rule: { ...RULE, id: "promo-1", code: "TWOUSES", usageLimit: 1, usageCount: 0 } }));
    const res = await pos.applyCoupon("TWOUSES");
    expect(res).toMatchObject({ ok: true, claimId, rule: { id: "promo-1", code: "TWOUSES" } });
    stubFetch();
    await pos.recordSale(couponSale("promo-1", { couponClaimId: claimId }));
    expect(appendedSales()[0].couponClaimId).toBe(claimId);
  });

  it("offline: a cached code applies while uses are left, and each sale spends one", async () => {
    const pos = await signedInPos(BACKEND_A);
    await withCachedCatalog(pos, {
      coupons: [{ ...RULE, id: "promo-2", codeHash: hash("tenant-1", "TWOUSES"), usageLimit: 2, usageCount: 1 }],
    });
    stubFetch(); // no network: the claim call fails, the cache decides
    const first = await pos.applyCoupon("twouses");
    expect(first).toMatchObject({ ok: true, rule: { id: "promo-2", code: "TWOUSES", usageCount: 1 } });
    expect("claimId" in first && first.claimId).toBeFalsy();
    await pos.recordSale(couponSale("promo-2"));
    stubFetch();
    expect(await pos.applyCoupon("TWOUSES")).toMatchObject({ ok: false, reason: "exhausted" });
  });

  it("offline: an unknown code is refused, and the cache never holds a code in clear", async () => {
    const pos = await signedInPos(BACKEND_A);
    await withCachedCatalog(pos, {
      coupons: [{ ...RULE, id: "promo-2", codeHash: hash("tenant-1", "TWOUSES"), usageLimit: null, usageCount: 0 }],
    });
    stubFetch();
    expect(await pos.applyCoupon("NOPE99")).toMatchObject({ ok: false, reason: "invalid" });
    const menu = await pos.getMenu();
    expect(JSON.stringify(menu)).not.toContain("TWOUSES");
  });

  it("offline: an automatic offer's cached count also counts the sales not yet synced", async () => {
    const pos = await signedInPos(BACKEND_A);
    await withCachedCatalog(pos, {
      promotions: [{ ...RULE, id: "auto-1", code: null, usageLimit: 5, usageCount: 2 }],
    });
    stubFetch();
    await pos.recordSale(couponSale("auto-1", { couponCode: undefined }));
    stubFetch(); // getMenu's background refresh fails: the cache stands
    const menu = await pos.getMenu();
    expect((menu!.promotions as { id: string; usageCount: number }[]).find((r) => r.id === "auto-1")?.usageCount).toBe(3);
  });

  it("refreshes the cached counts once a promoted sale has synced", async () => {
    const pos = await signedInPos(BACKEND_A);
    await withCachedCatalog(pos);
    const fetchFn = stubFetch();
    await pos.recordSale(couponSale("promo-1"));
    const row = { event_id: "e", seq: 1, type: "sale.recorded", payload: JSON.stringify(appendedSales()[0]), occurred_at: new Date().toISOString(), status: "synced", server_response: null };
    (pos as unknown as { onEventApplied: (r: unknown, res: unknown) => void }).onEventApplied(row, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchFn.mock.calls.map((c) => String(c[0]))).toContain(`${BACKEND_A}/api/pos/v1/catalog`);
  });
});
