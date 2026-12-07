import { describe, it, expect } from "vitest";
import { eq, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { placeOrder } from "@/server/ordering/service";
import { orders } from "@/server/ordering/schema";
import { getOrderProtection, setOrderProtection, DEFAULT_ORDER_PROTECTION } from "./settings";
import { PhoneOrderLimitError, OrderProtectionConfigError } from "./errors";
import { seedProtectionStore, auditActions } from "./test-helpers";

describe("order protection settings", () => {
  it("are all off by default", async () => {
    const { t } = await seedProtectionStore("lim-default");
    expect(await getOrderProtection(t.id)).toEqual(DEFAULT_ORDER_PROTECTION);
    expect(DEFAULT_ORDER_PROTECTION).toEqual({ maxOrdersPerPhonePerDay: null, phoneConfirmation: false, botCheck: false, minSecondsOnPage: 4 });
  });

  it("validates the daily limit and audits each change with before and after", async () => {
    const { t, audit } = await seedProtectionStore("lim-set");
    await expect(setOrderProtection(t.id, { maxOrdersPerPhonePerDay: 0 }, audit)).rejects.toBeInstanceOf(OrderProtectionConfigError);
    await expect(setOrderProtection(t.id, { maxOrdersPerPhonePerDay: 21 }, audit)).rejects.toBeInstanceOf(OrderProtectionConfigError);
    await expect(setOrderProtection(t.id, { maxOrdersPerPhonePerDay: 1.5 }, audit)).rejects.toBeInstanceOf(OrderProtectionConfigError);
    await setOrderProtection(t.id, { maxOrdersPerPhonePerDay: 3 }, audit);
    expect((await getOrderProtection(t.id)).maxOrdersPerPhonePerDay).toBe(3);
    await setOrderProtection(t.id, { maxOrdersPerPhonePerDay: null }, audit);
    expect((await getOrderProtection(t.id)).maxOrdersPerPhonePerDay).toBeNull();
    const events = (await auditActions(t.id)).filter((e) => e.action === "settings.order_protection_changed");
    expect(events).toHaveLength(2);
    expect(events[0].metadata).toMatchObject({ before: { maxOrdersPerPhonePerDay: null }, after: { maxOrdersPerPhonePerDay: 3 } });
  });
});

describe("placeOrder per-phone daily limit", () => {
  it("refuses the shopper's order past the limit, however the number is spelled", async () => {
    const { t, audit, order } = await seedProtectionStore("lim-web");
    await setOrderProtection(t.id, { maxOrdersPerPhonePerDay: 2 }, audit);
    await placeOrder(t.id, order());
    await placeOrder(t.id, order({ customerPhone: "+201012345678" }));
    const err = await placeOrder(t.id, order({ customerPhone: "010 1234 5678" })).catch((e) => e);
    expect(err).toBeInstanceOf(PhoneOrderLimitError);
    expect(err.code).toBe("phone_order_limit");
    expect(err.missedReason).toBe("phone_limit");
    await expect(placeOrder(t.id, order({ customerPhone: "01112345678" }))).resolves.toMatchObject({ orderNumber: 3 });
  });

  it("counts only today's open orders: cancelled, rejected and yesterday's do not count", async () => {
    const { t, audit, order } = await seedProtectionStore("lim-open");
    await setOrderProtection(t.id, { maxOrdersPerPhonePerDay: 1 }, audit);
    const a = await placeOrder(t.id, order());
    await withTenant(t.id, (tx) => tx.update(orders).set({ status: "cancelled" }).where(eq(orders.id, a.orderId)));
    const b = await placeOrder(t.id, order());
    await withTenant(t.id, (tx) => tx.update(orders).set({ status: "rejected" }).where(eq(orders.id, b.orderId)));
    const c = await placeOrder(t.id, order());
    await withTenant(t.id, (tx) => tx.update(orders).set({ placedAt: sql`now() - interval '2 days'` }).where(eq(orders.id, c.orderId)));
    const d = await placeOrder(t.id, order());
    await withTenant(t.id, (tx) => tx.update(orders).set({ status: "completed" }).where(eq(orders.id, d.orderId)));
    await expect(placeOrder(t.id, order())).rejects.toBeInstanceOf(PhoneOrderLimitError);
  });

  it("refuses WhatsApp orders past the limit too", async () => {
    const { t, audit, order } = await seedProtectionStore("lim-wa");
    await setOrderProtection(t.id, { maxOrdersPerPhonePerDay: 1 }, audit);
    await placeOrder(t.id, order());
    await expect(placeOrder(t.id, order({ channel: "whatsapp", customerPhone: "+201012345678", audit: { fingerprint: audit.fingerprint, actorType: "customer" } })))
      .rejects.toBeInstanceOf(PhoneOrderLimitError);
  });

  it("never refuses a POS sale or the merchant's own staff-placed order", async () => {
    const { t, audit, order, staff } = await seedProtectionStore("lim-pos");
    await setOrderProtection(t.id, { maxOrdersPerPhonePerDay: 1 }, audit);
    await placeOrder(t.id, order());
    await expect(placeOrder(t.id, order({ channel: "pos", cashierUserId: staff.id, audit }))).resolves.toBeTruthy();
    await expect(placeOrder(t.id, order({ audit }))).resolves.toBeTruthy();
  });

  it("is atomic: concurrent orders from one number cannot both pass a limit of one", async () => {
    const { t, audit, order } = await seedProtectionStore("lim-race");
    await setOrderProtection(t.id, { maxOrdersPerPhonePerDay: 1 }, audit);
    const results = await Promise.allSettled([placeOrder(t.id, order()), placeOrder(t.id, order()), placeOrder(t.id, order())]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason instanceof PhoneOrderLimitError)).toBe(true);
  });
});
