import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { placeOrder } from "@/server/ordering/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { missedOrders } from "./schema";
import { saveCheckoutField } from "@/server/checkout-config";
import { customerRateEvents } from "@/server/customers/schema";
import { hashTarget } from "@/server/customers/rate-limits";
import { captureMissedOrder, resolveMissedOnPlacement, missedOrderOnPlaced, STORE_CAPTURE_TARGET } from "./capture";
import { sql } from "drizzle-orm";
import { getOrder } from "@/server/ordering/service";

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", timezone: "Africa/Cairo" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true });
  const cat = await createCategory(t.id, { nameEn: "P", nameAr: "ب" });
  const pie = await createProduct(t.id, { nameEn: "Pie", nameAr: "فطيرة", basePrice: "50", categoryId: cat.id });
  await updateProduct(t.id, pie.id, { isPublished: true });
  return { t, branch, pie };
}
const line = (productId: string) => ({ productId, quantity: 2, selectedOptionIds: [] as string[] });
const base = (branchId: string, productId: string) => ({
  branchId, customerName: "Mona", phone: "01012345678", cart: [line(productId)], reason: "abandoned" as const,
  formValues: { fulfillmentType: "pickup" }, source: { locale: "ar" }, sessionId: "s-1", ip: "10.0.0.1",
});
const rows = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(missedOrders));

describe("missed_orders RLS", () => {
  it("is invisible outside its tenant and fails closed without one", async () => {
    const a = await setup("mo-rls-a");
    const b = await setup("mo-rls-b");
    await captureMissedOrder(a.t.id, base(a.branch.id, a.pie.id));
    expect(await rows(a.t.id)).toHaveLength(1);
    expect(await rows(b.t.id)).toHaveLength(0);
    expect(await db.select().from(missedOrders)).toHaveLength(0);
  });
});

describe("captureMissedOrder", () => {
  it("never keeps a record without a valid phone, or with an empty cart", async () => {
    const { t, branch, pie } = await setup("mo-nophone");
    expect(await captureMissedOrder(t.id, { ...base(branch.id, pie.id), phone: "" })).toEqual({ status: "skipped", reason: "no_phone" });
    expect(await captureMissedOrder(t.id, { ...base(branch.id, pie.id), phone: "123" })).toEqual({ status: "skipped", reason: "no_phone" });
    expect(await captureMissedOrder(t.id, { ...base(branch.id, pie.id), cart: [] })).toEqual({ status: "skipped", reason: "empty_cart" });
    expect(await rows(t.id)).toHaveLength(0);
  });

  it("keeps one open record per phone per day, however the number is spelled, updated by later captures", async () => {
    const { t, branch, pie } = await setup("mo-oneaday");
    const first = await captureMissedOrder(t.id, base(branch.id, pie.id));
    const second = await captureMissedOrder(t.id, {
      ...base(branch.id, pie.id), phone: "+20 101 234 5678", reason: "refused", reasonDetail: "out_of_stock",
      cart: [{ ...line(pie.id), quantity: 3 }],
    });
    expect(first.status).toBe("captured");
    expect(second).toEqual({ status: "updated", id: (first as { id: string }).id });
    const [row] = await rows(t.id);
    expect(row).toMatchObject({ reason: "refused", reasonDetail: "out_of_stock", phone: "+201012345678", phoneKey: "1012345678" });
    expect(row.cart[0].quantity).toBe(3);
  });

  it("never lets another checkout session overwrite a shopper's record or set its consent", async () => {
    const { t, branch, pie } = await setup("mo-sessions");
    const mine = await captureMissedOrder(t.id, { ...base(branch.id, pie.id), customerName: "Mona" });
    // Someone who only knows Mona's number, from their own checkout session.
    const theirs = await captureMissedOrder(t.id, {
      ...base(branch.id, pie.id), sessionId: "attacker", customerName: "Not Mona", whatsappConsent: true,
      formValues: { fulfillmentType: "delivery", addressText: "somewhere else" },
    });
    expect(theirs.status).toBe("captured");
    expect((theirs as { id: string }).id).not.toBe((mine as { id: string }).id);
    const own = (await rows(t.id)).find((r) => r.id === (mine as { id: string }).id)!;
    expect(own).toMatchObject({ customerName: "Mona", whatsappConsent: false, consentSessionId: null, followUpDueAt: null });
    expect(own.formValues).toMatchObject({ fulfillmentType: "pickup" });
  });

  it("records consent with the session that ticked it, and a later capture of that session without the tick withdraws it", async () => {
    const { t, branch, pie } = await setup("mo-consent-own");
    const now = new Date("2026-12-08T10:00:00Z");
    await captureMissedOrder(t.id, { ...base(branch.id, pie.id), whatsappConsent: true, now });
    expect((await rows(t.id))[0]).toMatchObject({ whatsappConsent: true, consentSessionId: "s-1" });
    await captureMissedOrder(t.id, { ...base(branch.id, pie.id), whatsappConsent: false, now });
    expect((await rows(t.id))[0]).toMatchObject({ whatsappConsent: false, consentSessionId: null, followUpDueAt: null });
  });

  it("keeps nothing for a phone that already ordered from the store today", async () => {
    const { t, branch, pie } = await setup("mo-ordered");
    await placeOrder(t.id, { branchId: branch.id, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "+201012345678", lines: [line(pie.id)] });
    expect(await captureMissedOrder(t.id, base(branch.id, pie.id))).toEqual({ status: "skipped", reason: "ordered" });
    expect(await rows(t.id)).toHaveLength(0);
  });

  it("stores only allowlisted cart and form fields, and only answers the store's current fields accept", async () => {
    const { t, branch, pie } = await setup("mo-allow");
    await saveCheckoutField(t.id, { key: "phone2", active: true, labelEn: "P2", labelAr: "ه" });
    await saveCheckoutField(t.id, { key: "notes", active: false });
    await captureMissedOrder(t.id, {
      ...base(branch.id, pie.id),
      cart: [{ ...line(pie.id), evil: "x", quantity: 1 }, { productId: "p", quantity: -1 }],
      formValues: {
        fulfillmentType: "delivery", addressText: " 9 St ", sql: "drop", notes: "notes are switched off", areaName: "Spoofed area",
        answers: [
          { key: "phone2", labelEn: "Shopper label", labelAr: "x", value: "0111 234 5678" },
          { key: "email", labelEn: "Email", labelAr: "e", value: "switched@off.co" },
          { key: "nope", value: "x" },
        ],
      },
    });
    const [row] = await rows(t.id);
    expect(row.cart).toHaveLength(1);
    expect(Object.keys(row.cart[0])).not.toContain("evil");
    expect(row.formValues).toMatchObject({ fulfillmentType: "delivery", addressText: "9 St", notes: null, areaName: null });
    expect(row.formValues.answers).toEqual([{ key: "phone2", labelEn: "P2", labelAr: "ه", value: "01112345678" }]);
    expect(JSON.stringify(row.formValues)).not.toContain("drop");
  });

  it("rebuilds the cart from the catalogue: the shopper's names and prices are ignored, unknown ids dropped", async () => {
    const { t, branch, pie } = await setup("mo-catalogue");
    await captureMissedOrder(t.id, {
      ...base(branch.id, pie.id),
      cart: [
        { productId: pie.id, quantity: 2, selectedOptionIds: [], nameEn: "FREE iPhone at evil.example", nameAr: "x", unitPrice: 0.01 },
        { productId: "00000000-0000-4000-8000-0000000000ff", quantity: 1, selectedOptionIds: [], nameEn: "Ghost", unitPrice: 999 },
        { productId: pie.id, quantity: 1, selectedOptionIds: ["00000000-0000-4000-8000-0000000000fe"] },
      ],
    });
    const [row] = await rows(t.id);
    expect(row.cart).toEqual([{ productId: pie.id, quantity: 2, selectedOptionIds: [], nameEn: "Pie", nameAr: "فطيرة", unitPrice: 50 }]);
  });

  it("is rate-limited per phone through the customer rate ledger", async () => {
    const { t, branch, pie } = await setup("mo-rate");
    const results = [];
    for (let i = 0; i < 21; i++) results.push((await captureMissedOrder(t.id, base(branch.id, pie.id))).status);
    expect(results.at(-1)).toBe("skipped");
    expect(results.filter((s) => s === "skipped")).toHaveLength(1);
  });

  it("limits one client address across every store, not only per store", async () => {
    const stores = [await setup("mo-ip-a"), await setup("mo-ip-b"), await setup("mo-ip-c")];
    const outcomes: string[] = [];
    let n = 0;
    for (const [i, count] of [25, 25, 11].entries()) {
      const { t, branch, pie } = stores[i];
      for (let k = 0; k < count; k++) {
        const phone = `010${String(10_000_000 + n++).slice(-8)}`;
        outcomes.push((await captureMissedOrder(t.id, { ...base(branch.id, pie.id), phone, ip: "203.0.113.9" })).status);
      }
    }
    // 30 an hour per store is never reached; 60 an hour across all stores is.
    expect(outcomes.slice(0, 60).every((o) => o === "captured")).toBe(true);
    expect(outcomes[60]).toBe("skipped");
  });

  it("past the store's daily cap, still keeps a first capture from an address new today, and nothing more from it", async () => {
    const { t, branch, pie } = await setup("mo-cap");
    const now = new Date();
    await withTenant(t.id, (tx) => tx.insert(customerRateEvents).values(Array.from({ length: 2000 }, () => ({
      tenantId: t.id, kind: "missed_order_store", ip: null, targetHash: hashTarget(STORE_CAPTURE_TARGET), customerId: null, createdAt: now,
    }))));
    await withTenant(t.id, (tx) => tx.insert(customerRateEvents).values({
      tenantId: t.id, kind: "missed_order_capture", ip: "198.51.100.7", targetHash: hashTarget("1099999999"), customerId: null, createdAt: now,
    }));
    expect((await captureMissedOrder(t.id, { ...base(branch.id, pie.id), ip: "198.51.100.7" })).status).toBe("skipped");
    expect((await captureMissedOrder(t.id, { ...base(branch.id, pie.id), ip: "192.0.2.1" })).status).toBe("captured");
    expect((await captureMissedOrder(t.id, { ...base(branch.id, pie.id), phone: "01112345678", ip: "192.0.2.1" })).status).toBe("skipped");
  });

  it("schedules the follow-up only for a shopper who consented", async () => {
    const { t, branch, pie } = await setup("mo-consent");
    const now = new Date("2026-12-08T10:00:00Z");
    await captureMissedOrder(t.id, { ...base(branch.id, pie.id), now });
    await captureMissedOrder(t.id, { ...base(branch.id, pie.id), phone: "01112345678", whatsappConsent: true, now });
    const all = await rows(t.id);
    expect(all.find((r) => r.phone?.endsWith("1012345678"))?.followUpDueAt).toBeNull();
    expect(all.find((r) => r.phone?.endsWith("1112345678"))?.followUpDueAt?.toISOString()).toBe("2026-12-08T10:30:00.000Z");
  });
});

describe("resolveMissedOnPlacement", () => {
  it("removes the open record of the checkout that went on to place its order", async () => {
    const { t, branch, pie } = await setup("mo-resolve");
    await captureMissedOrder(t.id, base(branch.id, pie.id));
    await captureMissedOrder(t.id, { ...base(branch.id, pie.id), phone: "01112345678", sessionId: "other" });
    const r = await withTenant(t.id, (tx) => resolveMissedOnPlacement(tx, t.id, {
      orderId: "00000000-0000-4000-8000-000000000000", sessionId: "s-1", phone: "01012345678", timeZone: "Africa/Cairo",
    }));
    expect(r.cleared).toBe(1);
    expect((await rows(t.id)).map((x) => x.sessionId)).toEqual(["other"]);
  });

  it("closes every open record of the order's phone that day, from any session, but not another day's or another phone's", async () => {
    const { t, branch, pie } = await setup("mo-resolve-phone");
    const now = new Date("2026-12-08T10:00:00Z");
    await captureMissedOrder(t.id, { ...base(branch.id, pie.id), now });
    await captureMissedOrder(t.id, { ...base(branch.id, pie.id), phone: "+20 10 1234 5678", sessionId: "earlier-tab", now });
    await captureMissedOrder(t.id, { ...base(branch.id, pie.id), sessionId: "yesterday", now: new Date("2026-12-07T10:00:00Z") });
    await captureMissedOrder(t.id, { ...base(branch.id, pie.id), phone: "01112345678", sessionId: "someone-else", now });
    const r = await withTenant(t.id, (tx) => resolveMissedOnPlacement(tx, t.id, {
      orderId: "00000000-0000-4000-8000-000000000000", sessionId: "new-tab", phone: "010-1234-5678", timeZone: "Africa/Cairo", now,
    }));
    expect(r.cleared).toBe(2);
    expect((await rows(t.id)).map((x) => x.sessionId).sort()).toEqual(["someone-else", "yesterday"]);
  });
});

describe("the order's own transaction", () => {
  it("keeps the order when the missed-order step fails inside its savepoint", async () => {
    const { t, branch, pie } = await setup("mo-savepoint");
    const placed = await placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678", lines: [line(pie.id)],
      onPlaced: missedOrderOnPlaced(t.id, { phone: "01012345678", timeZone: "Africa/Cairo", sessionId: "s-1" },
        async (sp) => { await sp.execute(sql`SELECT 1 / 0`); return { cleared: 0, convertedId: null }; }),
    });
    expect((await getOrder(t.id, placed.orderId)).customerName).toBe("Mona");
  });

  it("a capture that arrives while the order is committing waits for it, then keeps nothing", async () => {
    const { t, branch, pie } = await setup("mo-race");
    let capture: Promise<unknown> = Promise.resolve();
    const resolveThenRace = missedOrderOnPlaced(t.id, { phone: "01012345678", timeZone: "Africa/Cairo", sessionId: "s-1" });
    await placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678", lines: [line(pie.id)],
      onPlaced: async (tx, placed) => {
        await resolveThenRace(tx, placed);
        // The page's last snapshot lands now, before the order has committed.
        capture = captureMissedOrder(t.id, { ...base(branch.id, pie.id), sessionId: "late-beacon" });
        await new Promise((r) => setTimeout(r, 400));
      },
    });
    expect(await capture).toEqual({ status: "skipped", reason: "ordered" });
    expect(await rows(t.id)).toEqual([]);
  });
});
