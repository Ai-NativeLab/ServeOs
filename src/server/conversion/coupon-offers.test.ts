import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { setVatEnabled } from "@/server/tenancy/settings";
import { placeOrder, getOrder } from "@/server/ordering/service";
import { createPromotion, setPromotionStatus, updatePromotion } from "@/server/promotions/service";
import { postPurchaseOfferFor } from "./post-purchase";
import { updateConversionSettings } from "./settings";
import { exitOfferForCheckout, revealExitOffer } from "./exit-offer";
import { ConversionSettingsError } from "./errors";

// Review #237 item 4: a coupon handed out by the exit offer or the
// post-purchase offer is limited per customer, live when shown, and its code
// never sits in the page data — it is revealed when the offer fires.

const audit = { fingerprint: emptyFingerprint(), actorUserId: null };

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Food", nameAr: "طعام" });
  const make = async (nameEn: string, basePrice: string) => {
    const p = await createProduct(t.id, { nameEn, nameAr: nameEn, basePrice, categoryId: cat.id });
    await updateProduct(t.id, p.id, { isPublished: true });
    return p;
  };
  const [a, c] = [await make("A", "50"), await make("C", "10")];
  await setVatEnabled(t.id, false);
  return { t, branch, a, c };
}

const exitOn = { enabled: true, couponCode: "STAY10", messageEn: "Wait!", messageAr: "انتظر!" };

describe("coupons the offers hand out must be limited per customer", () => {
  it("refuses a coupon with no per-customer limit for the exit offer and the post-purchase offer", async () => {
    const { t, c } = await setup("co-limit");
    const open = await createPromotion(t.id, { nameEn: "Open", code: "STAY10", type: "percentage", value: "10", channels: ["web"] }, audit);
    await expect(updateConversionSettings(t.id, { exitOffer: exitOn }, audit)).rejects.toBeInstanceOf(ConversionSettingsError);
    await expect(updateConversionSettings(t.id, { postPurchase: { enabled: true, productId: c.id, couponCode: "STAY10" } }, audit))
      .rejects.toBeInstanceOf(ConversionSettingsError);
    await updatePromotion(t.id, open.id, { nameEn: "Open", code: "STAY10", type: "percentage", value: "10", channels: ["web"], perCustomerLimit: 1 }, audit);
    await expect(updateConversionSettings(t.id, { exitOffer: exitOn }, audit)).resolves.toBeTruthy();
    await expect(updateConversionSettings(t.id, { postPurchase: { enabled: true, productId: c.id, couponCode: "STAY10" } }, audit)).resolves.toBeTruthy();
  });
});

describe("exit offer: the code stays off the page until the offer fires", () => {
  async function withExit(slug: string) {
    const s = await setup(slug);
    const promo = await createPromotion(t(s), { nameEn: "Stay", code: "STAY10", type: "percentage", value: "10", channels: ["web"], perCustomerLimit: 1 }, audit);
    await updateConversionSettings(s.t.id, { exitOffer: exitOn }, audit);
    return { ...s, promo };
  }
  const t = (s: { t: { id: string } }) => s.t.id;

  it("renders the message only — no code — and only while the coupon is live", async () => {
    const s = await withExit("co-render");
    const shown = await exitOfferForCheckout(s.t.id, s.branch.id);
    expect(shown).toEqual({ messageEn: "Wait!", messageAr: "انتظر!" });
    expect(JSON.stringify(shown)).not.toContain("STAY10");
    await setPromotionStatus(s.t.id, s.promo.id, "paused", audit);
    expect(await exitOfferForCheckout(s.t.id, s.branch.id)).toBeNull();
  });

  it("reveals the code to a checkout session when the offer fires, rate-limited per session", async () => {
    const s = await withExit("co-reveal");
    const session = crypto.randomUUID();
    const ask = () => revealExitOffer(s.t.id, { branchId: s.branch.id, session, ip: "203.0.113.9" });
    expect(await ask()).toEqual({ ok: true, code: "STAY10" });
    await ask();
    await ask();
    expect(await ask()).toEqual({ ok: false, reason: "too_many_attempts" });
    // Another session from elsewhere is unaffected.
    expect(await revealExitOffer(s.t.id, { branchId: s.branch.id, session: crypto.randomUUID(), ip: "198.51.100.4" }))
      .toEqual({ ok: true, code: "STAY10" });
  });

  it("reveals nothing when the offer is off or its coupon is no longer live", async () => {
    const s = await withExit("co-dead");
    await setPromotionStatus(s.t.id, s.promo.id, "paused", audit);
    expect(await revealExitOffer(s.t.id, { branchId: s.branch.id, session: crypto.randomUUID(), ip: "203.0.113.9" }))
      .toEqual({ ok: false, reason: "unavailable" });
    await setPromotionStatus(s.t.id, s.promo.id, "active", audit);
    await updateConversionSettings(s.t.id, { exitOffer: { enabled: false } }, audit);
    expect(await revealExitOffer(s.t.id, { branchId: s.branch.id, session: crypto.randomUUID(), ip: "203.0.113.9" }))
      .toEqual({ ok: false, reason: "unavailable" });
  });
});

describe("post-purchase offer and its coupon", () => {
  it("carries no code to the page, and is hidden once its coupon is no longer live", async () => {
    const s = await setup("co-pp");
    const promo = await createPromotion(s.t.id, { nameEn: "Half", code: "HALF50", type: "percentage", value: "50", channels: ["web"], perCustomerLimit: 1 }, audit);
    await updateConversionSettings(s.t.id, { postPurchase: { enabled: true, productId: s.c.id, couponCode: "HALF50" } }, audit);
    const first = await placeOrder(s.t.id, {
      branchId: s.branch.id, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
      lines: [{ productId: s.a.id, quantity: 1, selectedOptionIds: [] }],
    });
    const o = await getOrder(s.t.id, first.orderId);
    const offer = await postPurchaseOfferFor(s.t.id, o);
    expect(offer).toMatchObject({ productId: s.c.id, discounted: true });
    expect(JSON.stringify(offer)).not.toContain("HALF50");
    await setPromotionStatus(s.t.id, promo.id, "paused", audit);
    expect(await postPurchaseOfferFor(s.t.id, o)).toBeNull();
  });
});
