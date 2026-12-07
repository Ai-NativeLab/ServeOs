import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch } from "@/server/branches/service";
import { createCategory, createProduct } from "@/server/catalog/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import {
  createPromotion, updatePromotion, setPromotionStatus, deletePromotion, listPromotions,
  loadPromotionRules, lookupCoupon, normalizePromotionInput,
} from "./service";
import { DuplicateCouponCodeError, PromotionValidationError } from "./errors";
import { promotions } from "./schema";

const audit = { fingerprint: emptyFingerprint(), actorUserId: null };

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  const cat = await createCategory(t.id, { nameEn: "Pizza", nameAr: "بيتزا" });
  const pizza = await createProduct(t.id, { nameEn: "Margherita", nameAr: "مارجريتا", basePrice: "100", categoryId: cat.id });
  return { t, branch, cat, pizza };
}

async function actions(tenantId: string): Promise<string[]> {
  const rows = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.tenantId, tenantId)));
  return rows.map((r) => r.action);
}

describe("normalizePromotionInput", () => {
  it("normalises codes to upper case and rejects malformed ones", () => {
    expect(normalizePromotionInput({ nameEn: "x", code: " save10 ", type: "percentage", value: "10" }).code).toBe("SAVE10");
    expect(() => normalizePromotionInput({ nameEn: "x", code: "a b", type: "percentage", value: "10" })).toThrow(PromotionValidationError);
  });
  it("treats a blank code as an automatic offer", () => {
    expect(normalizePromotionInput({ nameEn: "x", code: "  ", type: "fixed", value: 5 }).code).toBeNull();
  });
  it("validates each type's value", () => {
    expect(() => normalizePromotionInput({ nameEn: "x", type: "percentage", value: "120" })).toThrow(/percentage/);
    expect(() => normalizePromotionInput({ nameEn: "x", type: "fixed", value: "0" })).toThrow(/amount/);
    expect(() => normalizePromotionInput({ nameEn: "x", type: "fixed", value: "1.234" })).toThrow(/decimals/);
    expect(() => normalizePromotionInput({ nameEn: "x", type: "buy_x_get_y" })).toThrow(/quantities/);
    expect(normalizePromotionInput({ nameEn: "x", type: "buy_x_get_y", buyQuantity: 2, getQuantity: 1 }).value).toBe("100.00");
    expect(normalizePromotionInput({ nameEn: "x", type: "free_delivery", value: "9" }).value).toBeNull();
  });
  it("validates the window and the weekly schedule", () => {
    const a = new Date("2026-12-10T00:00:00Z");
    expect(() => normalizePromotionInput({ nameEn: "x", type: "fixed", value: 5, startsAt: a, endsAt: a })).toThrow(/after start/);
    expect(() => normalizePromotionInput({ nameEn: "x", type: "fixed", value: 5, schedule: [{ days: [], start: "10:00", end: "11:00" }] })).toThrow(/day/);
    expect(() => normalizePromotionInput({ nameEn: "x", type: "fixed", value: 5, schedule: [{ days: [1], start: "25:00", end: "11:00" }] })).toThrow(/HH:MM/);
    expect(() => normalizePromotionInput({ nameEn: "x", type: "fixed", value: 5, channels: [] })).toThrow(/channel/);
  });
});

describe("promotions service", () => {
  it("creates, updates, pauses, resumes and deletes — every mutation audited", async () => {
    const { t } = await setup("promo-crud");
    const p = await createPromotion(t.id, { nameEn: "Ten off", code: "tenoff", type: "percentage", value: "10" }, audit);
    expect(p.code).toBe("TENOFF");
    await updatePromotion(t.id, p.id, { nameEn: "Ten off", code: "TENOFF", type: "percentage", value: "12.5" }, audit);
    await setPromotionStatus(t.id, p.id, "paused", audit);
    await setPromotionStatus(t.id, p.id, "active", audit);
    await deletePromotion(t.id, p.id, audit);
    expect(await listPromotions(t.id)).toHaveLength(0);
    expect(await actions(t.id)).toEqual(expect.arrayContaining([
      "promotion.created", "promotion.updated", "promotion.paused", "promotion.resumed", "promotion.deleted",
    ]));
  });

  it("keeps codes unique per tenant, case-insensitively, but reusable after delete and across tenants", async () => {
    const { t } = await setup("promo-unique");
    const { t: other } = await setup("promo-unique-2");
    const p = await createPromotion(t.id, { nameEn: "A", code: "SAVEFIVE", type: "fixed", value: 5 }, audit);
    await expect(createPromotion(t.id, { nameEn: "B", code: "savefive", type: "fixed", value: 5 }, audit)).rejects.toBeInstanceOf(DuplicateCouponCodeError);
    await expect(createPromotion(other.id, { nameEn: "B", code: "savefive", type: "fixed", value: 5 }, audit)).resolves.toBeTruthy();
    await deletePromotion(t.id, p.id, audit);
    await expect(createPromotion(t.id, { nameEn: "C", code: "Savefive", type: "fixed", value: 5 }, audit)).resolves.toBeTruthy();
  });

  it("refuses ids from another tenant's catalog", async () => {
    const { t } = await setup("promo-ids");
    const { pizza: foreign } = await setup("promo-ids-2");
    await expect(createPromotion(t.id, { nameEn: "x", type: "fixed", value: 5, productIds: [foreign.id] }, audit))
      .rejects.toThrow(/product/);
  });

  it("refuses a NEW code shorter than 6 characters; an existing short code keeps working (review #6)", async () => {
    const { t, branch } = await setup("promo-code-length");
    await expect(createPromotion(t.id, { nameEn: "x", code: "ABCDE", type: "fixed", value: 5 }, audit)).rejects.toThrow(/6/);
    await expect(createPromotion(t.id, { nameEn: "x", code: "ABCDEF", type: "fixed", value: 5 }, audit)).resolves.toBeTruthy();
    const other = await createPromotion(t.id, { nameEn: "y", code: "LONGER1", type: "fixed", value: 5 }, audit);
    await expect(updatePromotion(t.id, other.id, { nameEn: "y", code: "ABC", type: "fixed", value: 5 }, audit)).rejects.toThrow(/6/);
    // A code issued before the rule: still found, and still editable as is.
    const [legacy] = await withTenant(t.id, (tx) => tx.insert(promotions).values({ tenantId: t.id, nameEn: "Old", code: "OLD", type: "fixed", value: "5.00" }).returning());
    expect((await lookupCoupon(t.id, "old", { channel: "web", branchId: branch.id, now: new Date(), timeZone: "Africa/Cairo" })).ok).toBe(true);
    await expect(updatePromotion(t.id, legacy.id, { nameEn: "Old, renamed", code: "OLD", type: "fixed", value: 6 }, audit)).resolves.toBeTruthy();
  });

  it("never lets an edit write usageCount", async () => {
    const { t } = await setup("promo-count");
    const p = await createPromotion(t.id, { nameEn: "x", code: "COUNTED", type: "fixed", value: 5, usageLimit: 3 }, audit);
    await withTenant(t.id, (tx) => tx.update(promotions).set({ usageCount: 2 }).where(eq(promotions.id, p.id)));
    const after = await updatePromotion(t.id, p.id, { nameEn: "y", code: "COUNTED", type: "fixed", value: 6, usageLimit: 5 }, audit);
    expect(after.usageCount).toBe(2);
  });
});

describe("loadPromotionRules", () => {
  it("expands category scope into product ids and serves coupons only when asked", async () => {
    const { t, cat, pizza, branch } = await setup("promo-rules");
    await createPromotion(t.id, { nameEn: "Pizza hour", type: "percentage", value: 20, categoryIds: [cat.id] }, audit);
    await createPromotion(t.id, { nameEn: "Coupon", code: "HELLO1", type: "fixed", value: 10 }, audit);
    const auto = await loadPromotionRules(t.id, { channel: "web", branchId: branch.id });
    expect(auto).toHaveLength(1);
    expect(auto[0].productIds).toEqual([pizza.id]);
    const withCode = await loadPromotionRules(t.id, { channel: "web", branchId: branch.id, couponCode: "hello1" });
    expect(withCode.map((r) => r.code).sort()).toEqual(["HELLO1", null].sort());
    const all = await loadPromotionRules(t.id, { includeCoupons: true });
    expect(all).toHaveLength(2);
  });

  it("drops automatic offers for another channel or branch", async () => {
    const { t, branch } = await setup("promo-rules-filter");
    const other = await createBranch(t.id, { name: "Other" });
    await createPromotion(t.id, { nameEn: "POS only", type: "fixed", value: 5, channels: ["pos"] }, audit);
    await createPromotion(t.id, { nameEn: "Other branch", type: "fixed", value: 5, branchIds: [other.id] }, audit);
    expect(await loadPromotionRules(t.id, { channel: "web", branchId: branch.id })).toHaveLength(0);
  });
});

describe("lookupCoupon", () => {
  const ctx = (branchId: string, now = new Date("2026-12-07T10:00:00Z")) => ({ channel: "web" as const, branchId, now, timeZone: "Africa/Cairo" });

  it("finds a code whatever its case", async () => {
    const { t, branch } = await setup("coupon-ok");
    await createPromotion(t.id, { nameEn: "x", code: "WELCOME", type: "percentage", value: 10 }, audit);
    const r = await lookupCoupon(t.id, "welcome", ctx(branch.id));
    expect(r.ok).toBe(true);
  });

  it("names each refusal", async () => {
    const { t, branch } = await setup("coupon-reasons");
    await createPromotion(t.id, { nameEn: "x", code: "OLDCODE", type: "fixed", value: 5, endsAt: new Date("2026-12-01T00:00:00Z") }, audit);
    await createPromotion(t.id, { nameEn: "x", code: "SOONCODE", type: "fixed", value: 5, startsAt: new Date("2026-12-20T00:00:00Z") }, audit);
    await createPromotion(t.id, { nameEn: "x", code: "POSONLY", type: "fixed", value: 5, channels: ["pos"] }, audit);
    const paused = await createPromotion(t.id, { nameEn: "x", code: "PAUSED", type: "fixed", value: 5 }, audit);
    await setPromotionStatus(t.id, paused.id, "paused", audit);
    const used = await createPromotion(t.id, { nameEn: "x", code: "USEDUP", type: "fixed", value: 5, usageLimit: 1 }, audit);
    await withTenant(t.id, (tx) => tx.update(promotions).set({ usageCount: 1 }).where(eq(promotions.id, used.id)));

    const reason = async (code: string) => {
      const r = await lookupCoupon(t.id, code, ctx(branch.id));
      return r.ok ? "ok" : r.reason;
    };
    expect(await reason("nope")).toBe("invalid");
    expect(await reason("OLDCODE")).toBe("expired");
    expect(await reason("SOONCODE")).toBe("not_started");
    expect(await reason("POSONLY")).toBe("not_applicable");
    expect(await reason("PAUSED")).toBe("invalid");
    expect(await reason("USEDUP")).toBe("exhausted");
  });
});

describe("promotions RLS isolation", () => {
  it("withTenant(A) cannot see or update tenant B's promotions", async () => {
    const { t: a } = await setup("promo-rls-a");
    const { t: b } = await setup("promo-rls-b");
    const pb = await createPromotion(b.id, { nameEn: "B's", code: "BEECODE", type: "fixed", value: 5 }, audit);
    expect(await withTenant(a.id, (tx) => tx.select().from(promotions))).toHaveLength(0);
    const updated = await withTenant(a.id, (tx) => tx.update(promotions).set({ usageCount: 99 }).where(eq(promotions.id, pb.id)).returning());
    expect(updated).toHaveLength(0);
    await expect(withTenant(a.id, (tx) => tx.insert(promotions).values({ tenantId: b.id, nameEn: "forged", type: "fixed", value: "1" })))
      .rejects.toThrow();
  });
});

describe("what the till is sent (review #3)", () => {
  it("sends only this branch's POS coupons, by hash and never in clear, beside the automatic offers", async () => {
    const { tillPromotions } = await import("./service");
    const { couponCodeHash } = await import("./coupon-hash");
    const { t, branch } = await setup("till-promos");
    const other = await createBranch(t.id, { name: "Other" });
    const auto = await createPromotion(t.id, { nameEn: "Happy", type: "percentage", value: 10, channels: ["pos"] }, audit);
    const pos = await createPromotion(t.id, { nameEn: "Till code", code: "TILLCODE", type: "fixed", value: 5, channels: ["pos"], cashierMayApply: true }, audit);
    await createPromotion(t.id, { nameEn: "Web only", code: "WEBONLY", type: "fixed", value: 5, channels: ["web"] }, audit);
    await createPromotion(t.id, { nameEn: "Elsewhere", code: "ELSEWHERE", type: "fixed", value: 5, channels: ["pos"], branchIds: [other.id] }, audit);

    const sent = await tillPromotions(t.id, branch.id);
    expect(sent.promotions.map((r) => r.id)).toEqual([auto.id]);
    expect(sent.coupons).toHaveLength(1);
    expect(sent.coupons[0]).toMatchObject({ id: pos.id, codeHash: couponCodeHash(t.id, "tillcode"), cashierMayApply: true, branchIds: null });
    expect("code" in sent.coupons[0]).toBe(false);
    expect(JSON.stringify(sent)).not.toMatch(/TILLCODE|WEBONLY|ELSEWHERE/);
  });

  it("hashes a code the way the till does", async () => {
    const { couponCodeHash } = await import("./coupon-hash");
    // The same vector apps/pos/electron/_offline/coupon-hash.test.ts pins.
    expect(couponCodeHash("tenant-1", " twouses ")).toBe("723d90a8fa1e1456fffbd4a98c5c78aa6e02c432479df0143a1202122dc4d1df");
  });
});
