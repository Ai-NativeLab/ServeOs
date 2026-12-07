import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch } from "@/server/branches/service";
import { missedOrders } from "./schema";
import { captureMissedOrder, resolveMissedOnPlacement } from "./capture";

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", timezone: "Africa/Cairo" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  return { t, branch };
}
const line = { productId: "11111111-1111-4111-8111-111111111111", quantity: 2, selectedOptionIds: [], nameEn: "Pie", nameAr: "فطيرة", unitPrice: 50 };
const base = (branchId: string) => ({
  branchId, customerName: "Mona", phone: "01012345678", cart: [line], reason: "abandoned" as const,
  formValues: { fulfillmentType: "pickup" }, source: { locale: "ar", sessionId: "s-1" }, ip: "10.0.0.1",
});
const rows = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(missedOrders));

describe("missed_orders RLS", () => {
  it("is invisible outside its tenant and fails closed without one", async () => {
    const a = await setup("mo-rls-a");
    const b = await setup("mo-rls-b");
    await captureMissedOrder(a.t.id, base(a.branch.id));
    expect(await rows(a.t.id)).toHaveLength(1);
    expect(await rows(b.t.id)).toHaveLength(0);
    expect(await db.select().from(missedOrders)).toHaveLength(0);
  });
});

describe("captureMissedOrder", () => {
  it("never keeps a record without a valid phone, or with an empty cart", async () => {
    const { t, branch } = await setup("mo-nophone");
    expect(await captureMissedOrder(t.id, { ...base(branch.id), phone: "" })).toEqual({ status: "skipped", reason: "no_phone" });
    expect(await captureMissedOrder(t.id, { ...base(branch.id), phone: "123" })).toEqual({ status: "skipped", reason: "no_phone" });
    expect(await captureMissedOrder(t.id, { ...base(branch.id), cart: [] })).toEqual({ status: "skipped", reason: "empty_cart" });
    expect(await rows(t.id)).toHaveLength(0);
  });

  it("keeps one open record per phone per day, however the number is spelled, updated by later captures", async () => {
    const { t, branch } = await setup("mo-oneaday");
    const first = await captureMissedOrder(t.id, base(branch.id));
    const second = await captureMissedOrder(t.id, {
      ...base(branch.id), phone: "+20 101 234 5678", reason: "refused", reasonDetail: "out_of_stock",
      cart: [{ ...line, quantity: 3 }],
    });
    expect(first.status).toBe("captured");
    expect(second).toEqual({ status: "updated", id: (first as { id: string }).id });
    const [row] = await rows(t.id);
    expect(row).toMatchObject({ reason: "refused", reasonDetail: "out_of_stock", phone: "+201012345678", phoneKey: "1012345678" });
    expect(row.cart[0].quantity).toBe(3);
  });

  it("stores only allowlisted cart and form fields", async () => {
    const { t, branch } = await setup("mo-allow");
    await captureMissedOrder(t.id, {
      ...base(branch.id),
      cart: [{ ...line, evil: "x", quantity: 1 }, { productId: "p", quantity: -1 }],
      formValues: { fulfillmentType: "delivery", addressText: " 9 St ", sql: "drop", answers: [{ key: "phone2", labelEn: "P2", labelAr: "ه", value: "0111" }, { key: "nope", value: "x" }] },
    });
    const [row] = await rows(t.id);
    expect(row.cart).toHaveLength(1);
    expect(Object.keys(row.cart[0])).not.toContain("evil");
    expect(row.formValues).toMatchObject({ fulfillmentType: "delivery", addressText: "9 St" });
    expect(row.formValues.answers).toEqual([{ key: "phone2", labelEn: "P2", labelAr: "ه", value: "0111" }]);
    expect(JSON.stringify(row.formValues)).not.toContain("drop");
  });

  it("is rate-limited per phone through the customer rate ledger", async () => {
    const { t, branch } = await setup("mo-rate");
    const results = [];
    for (let i = 0; i < 21; i++) results.push((await captureMissedOrder(t.id, base(branch.id))).status);
    expect(results.at(-1)).toBe("skipped");
    expect(results.filter((s) => s === "skipped")).toHaveLength(1);
  });

  it("schedules the follow-up only for a shopper who consented", async () => {
    const { t, branch } = await setup("mo-consent");
    const now = new Date("2026-12-08T10:00:00Z");
    await captureMissedOrder(t.id, { ...base(branch.id), now });
    await captureMissedOrder(t.id, { ...base(branch.id), phone: "01112345678", whatsappConsent: true, now });
    const all = await rows(t.id);
    expect(all.find((r) => r.phone.endsWith("1012345678"))?.followUpDueAt).toBeNull();
    expect(all.find((r) => r.phone.endsWith("1112345678"))?.followUpDueAt?.toISOString()).toBe("2026-12-08T10:30:00.000Z");
  });
});

describe("resolveMissedOnPlacement", () => {
  it("removes the open record of the checkout that went on to place its order", async () => {
    const { t, branch } = await setup("mo-resolve");
    await captureMissedOrder(t.id, base(branch.id));
    await captureMissedOrder(t.id, { ...base(branch.id), phone: "01112345678", source: { sessionId: "other" } });
    const r = await withTenant(t.id, (tx) => resolveMissedOnPlacement(tx, t.id, { orderId: "00000000-0000-4000-8000-000000000000", sessionId: "s-1" }));
    expect(r.cleared).toBe(1);
    expect((await rows(t.id)).map((x) => x.sessionId)).toEqual(["other"]);
  });
});
