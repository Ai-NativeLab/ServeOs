import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { orders, type OrderStatus } from "@/server/ordering/schema";
import { registerCustomer } from "./service";
import { listCustomerDirectory, getRegisteredCustomerDetail, getGuestCustomerDetail } from "./directory";

type Shop = { tenantId: string; branchId: string; n: number };

async function seedShop(slug: string): Promise<Shop> {
  const [t] = await db.insert(tenants).values({ slug, name: "Roma Pizza", country: "EG", vertical: "restaurant" }).returning();
  const [b] = await withTenant(t.id, (tx) => tx.insert(branches).values({ tenantId: t.id, name: "Main" }).returning());
  return { tenantId: t.id, branchId: b.id, n: 0 };
}

const daysAgo = (d: number) => new Date(Date.now() - d * 24 * 60 * 60_000);

/** An order row as checkout / the till / WhatsApp would have left it. */
async function order(shop: Shop, o: {
  name: string; phone: string; total?: string; status?: OrderStatus; placedAt?: Date;
  customerId?: string; channel?: "web" | "pos" | "whatsapp";
}) {
  const [row] = await withTenant(shop.tenantId, (tx) => tx.insert(orders).values({
    tenantId: shop.tenantId, branchId: shop.branchId, orderNumber: ++shop.n, fulfillmentType: "pickup",
    channel: o.channel ?? "web", status: o.status ?? "completed",
    customerName: o.name, customerPhone: o.phone, customerId: o.customerId ?? null,
    subtotal: o.total ?? "100", vatRateSnapshot: "0", vatAmount: "0", total: o.total ?? "100",
    statusToken: randomUUID(), placedAt: o.placedAt ?? new Date(),
  }).returning());
  return row;
}

describe("the dashboard's customer directory", () => {
  it("lists people who ordered without an account next to registered customers", async () => {
    const shop = await seedShop("dir-1");
    const ahmed = await registerCustomer(shop.tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123", phone: "01055555555" });
    await order(shop, { name: "Mona", phone: "01012345678", total: "120", placedAt: daysAgo(1) });

    const { entries, total } = await listCustomerDirectory(shop.tenantId);
    expect(total).toBe(2);
    // Most recently active first: Ahmed signed up just now, Mona ordered yesterday.
    expect(entries.map((e) => [e.kind, e.name])).toEqual([["registered", "Ahmed"], ["guest", "Mona"]]);
    expect(entries[0]).toMatchObject({ ref: ahmed.id, email: "ahmed@x.com", status: "active", orderCount: 0, orderValue: "0.00" });
    expect(entries[1]).toMatchObject({ phone: "01012345678", email: null, status: null, orderCount: 1, orderValue: "120.00" });
  });

  it("treats one phone number as one guest however it was typed, under the most recent name", async () => {
    const shop = await seedShop("dir-2");
    await order(shop, { name: "Mona", phone: "01012345678", total: "100", placedAt: daysAgo(9) });
    await order(shop, { name: "Mona H.", phone: "+201012345678", total: "50.50", placedAt: daysAgo(5) });
    const latest = await order(shop, { name: "Mona Hassan", phone: "201012345678", total: "25", placedAt: daysAgo(1), channel: "whatsapp" });
    await order(shop, { name: "Omar", phone: "01112345678", total: "10", placedAt: daysAgo(3) });

    const { entries } = await listCustomerDirectory(shop.tenantId);
    expect(entries.map((e) => e.name)).toEqual(["Mona Hassan", "Omar"]);
    expect(entries[0]).toMatchObject({ kind: "guest", ref: latest.id, orderCount: 3, orderValue: "175.50" });
    expect(entries[0].lastOrderAt?.getTime()).toBe(latest.placedAt.getTime());
  });

  it("counts a registered customer's orders on their own row, not as a guest", async () => {
    const shop = await seedShop("dir-3");
    const ahmed = await registerCustomer(shop.tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123", phone: "01012345678" });
    await order(shop, { name: "Ahmed", phone: "01012345678", total: "80", customerId: ahmed.id });
    await order(shop, { name: "Ahmed", phone: "01012345678", total: "20", customerId: ahmed.id });

    const { entries } = await listCustomerDirectory(shop.tenantId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "registered", orderCount: 2, orderValue: "100.00" });
  });

  it("leaves cancelled and rejected orders out of the value, but not out of the count", async () => {
    const shop = await seedShop("dir-4");
    await order(shop, { name: "Mona", phone: "01012345678", total: "100" });
    await order(shop, { name: "Mona", phone: "01012345678", total: "70", status: "cancelled" });
    await order(shop, { name: "Mona", phone: "01012345678", total: "30", status: "rejected" });
    const { entries } = await listCustomerDirectory(shop.tenantId);
    expect(entries[0]).toMatchObject({ orderCount: 3, orderValue: "100.00" });
  });

  it("leaves an order the courier returned out of the value, as a cancelled one (S6 review item 3)", async () => {
    const shop = await seedShop("dir-returned");
    await order(shop, { name: "Mona", phone: "01012345678", total: "100" });
    await order(shop, { name: "Mona", phone: "01012345678", total: "250", status: "returned" });
    const { entries } = await listCustomerDirectory(shop.tenantId);
    expect(entries[0]).toMatchObject({ orderCount: 2, orderValue: "100.00" });
  });

  it("does not turn anonymous till sales into a customer", async () => {
    const shop = await seedShop("dir-5");
    await order(shop, { name: "Walk-in", phone: "000000000", channel: "pos" });
    await order(shop, { name: "Walk-in", phone: "000000000", channel: "pos" });
    expect((await listCustomerDirectory(shop.tenantId)).total).toBe(0);
  });

  it("never shows another shop's customers or guests", async () => {
    const roma = await seedShop("dir-6");
    const nobio = await seedShop("dir-6b");
    await registerCustomer(roma.tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    await order(roma, { name: "Mona", phone: "01012345678" });
    expect((await listCustomerDirectory(nobio.tenantId)).total).toBe(0);
  });

  it("never carries the password hash", async () => {
    const shop = await seedShop("dir-7");
    const ahmed = await registerCustomer(shop.tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    const listed = await listCustomerDirectory(shop.tenantId);
    const detail = await getRegisteredCustomerDetail(shop.tenantId, ahmed.id);
    expect(JSON.stringify([listed, detail])).not.toContain(ahmed.passwordHash);
    expect(JSON.stringify([listed, detail])).not.toMatch(/passwordHash|password_hash/);
  });
});

describe("searching the customer directory", () => {
  async function busyShop(slug: string) {
    const shop = await seedShop(slug);
    await registerCustomer(shop.tenantId, { name: "Ahmed Ali", email: "ahmed@example.com", password: "secret-123", phone: "01055555555" });
    await registerCustomer(shop.tenantId, { name: "Sara", email: "sara@example.com", password: "secret-123" });
    await order(shop, { name: "Mona Hassan", phone: "01012345678", placedAt: daysAgo(2) });
    await order(shop, { name: "Omar", phone: "+201112345678", placedAt: daysAgo(1) });
    return shop;
  }
  const names = async (shop: Shop, search: string) =>
    (await listCustomerDirectory(shop.tenantId, { search })).entries.map((e) => e.name).sort();

  it("finds a past buyer by phone, however the merchant types it", async () => {
    const shop = await busyShop("dir-10");
    for (const typed of ["01012345678", "+20 101 234 5678", "201012345678", "0101234", "10123"]) {
      expect(await names(shop, typed), typed).toEqual(["Mona Hassan"]);
    }
    expect(await names(shop, "011 1234 5678")).toEqual(["Omar"]);
    // International spellings that keep the trunk zero, complete or partial.
    for (const typed of ["+20 010 1234 5678", "0020 010 1234 5678", "+20 010 12", "+20 101 23"]) {
      expect(await names(shop, typed), typed).toEqual(["Mona Hassan"]);
    }
    // A fragment both numbers share finds both.
    expect(await names(shop, "2345678")).toEqual(["Mona Hassan", "Omar"]);
    expect(await names(shop, "01055555555")).toEqual(["Ahmed Ali"]);
  });

  it("finds by part of a name, in any case — including a name a guest used on an earlier order", async () => {
    const shop = await busyShop("dir-11");
    await order(shop, { name: "M. Hassan (work)", phone: "01012345678", placedAt: daysAgo(30) });
    expect(await names(shop, "hassan")).toEqual(["Mona Hassan"]);
    expect(await names(shop, "(work)")).toEqual(["Mona Hassan"]);
    expect(await names(shop, "AHMED")).toEqual(["Ahmed Ali"]);
  });

  it("finds a registered customer by email", async () => {
    const shop = await busyShop("dir-12");
    expect(await names(shop, "sara@example.com")).toEqual(["Sara"]);
    expect(await names(shop, "@EXAMPLE")).toEqual(["Ahmed Ali", "Sara"]);
  });

  it("treats % and _ as the characters they are", async () => {
    const shop = await busyShop("dir-13");
    expect(await names(shop, "%")).toEqual([]);
    expect(await names(shop, "_")).toEqual([]);
  });

  it("returns nobody for a search that matches nobody, and everybody for a blank one", async () => {
    const shop = await busyShop("dir-14");
    expect(await names(shop, "zzz")).toEqual([]);
    expect(await names(shop, "   ")).toHaveLength(4);
  });
});

describe("paging the customer directory", () => {
  it("serves one page at a time, most recently active first, with the full count", async () => {
    const shop = await seedShop("dir-20");
    for (let i = 1; i <= 5; i++) {
      await order(shop, { name: `Guest ${i}`, phone: `0101234560${i}`, placedAt: daysAgo(i) });
    }
    const p1 = await listCustomerDirectory(shop.tenantId, { page: 1, pageSize: 2 });
    const p2 = await listCustomerDirectory(shop.tenantId, { page: 2, pageSize: 2 });
    const p3 = await listCustomerDirectory(shop.tenantId, { page: 3, pageSize: 2 });
    expect(p1).toMatchObject({ total: 5, page: 1, pageSize: 2, pageCount: 3 });
    expect([p1, p2, p3].map((p) => p.entries.map((e) => e.name))).toEqual([
      ["Guest 1", "Guest 2"], ["Guest 3", "Guest 4"], ["Guest 5"],
    ]);
  });

  it("still reports the total on a page past the end, and survives nonsense paging", async () => {
    const shop = await seedShop("dir-21");
    await order(shop, { name: "Mona", phone: "01012345678" });
    expect(await listCustomerDirectory(shop.tenantId, { page: 9, pageSize: 2 })).toMatchObject({ entries: [], total: 1, pageCount: 1 });
    const odd = await listCustomerDirectory(shop.tenantId, { page: -3, pageSize: 100000 });
    expect(odd.page).toBe(1);
    expect(odd.pageSize).toBeLessThanOrEqual(100);
    expect(odd.entries).toHaveLength(1);
  });

  it("answers an absurd page number with an empty page, not an error", async () => {
    const shop = await seedShop("dir-21b");
    await order(shop, { name: "Mona", phone: "01012345678" });
    for (const page of [1e308, Number.MAX_SAFE_INTEGER, Infinity, -Infinity]) {
      const result = await listCustomerDirectory(shop.tenantId, { page, pageSize: 25 });
      expect(result.total, String(page)).toBe(1);
      expect(Number.isSafeInteger(result.page), String(page)).toBe(true);
    }
    for (const page of [NaN, 0, 1.9]) {
      expect((await listCustomerDirectory(shop.tenantId, { page })).entries, String(page)).toHaveLength(1);
    }
    const sizes = await listCustomerDirectory(shop.tenantId, { pageSize: NaN });
    expect(sizes.pageSize).toBe(25);
  });

  it("pages a search, not the whole list", async () => {
    const shop = await seedShop("dir-22");
    for (let i = 1; i <= 3; i++) await order(shop, { name: `Mona ${i}`, phone: `0101234560${i}`, placedAt: daysAgo(i) });
    await order(shop, { name: "Omar", phone: "01112345678" });
    const page = await listCustomerDirectory(shop.tenantId, { search: "mona", page: 2, pageSize: 2 });
    expect(page).toMatchObject({ total: 3, pageCount: 2 });
    expect(page.entries.map((e) => e.name)).toEqual(["Mona 3"]);
  });
});

describe("how the directory describes a phone number", () => {
  it("keeps 'verified on the handset' and 'confirmed by the account holder' apart", async () => {
    const shop = await seedShop("dir-25");
    const mk = (n: string) => registerCustomer(shop.tenantId, { name: n, email: `${n}@x.com`, password: "secret-123", phone: "01012345678" });
    const [handset, holder, both] = [await mk("handset"), await mk("holder"), await mk("both")];
    await mk("neither");
    const { customers } = await import("./schema");
    const { eq } = await import("drizzle-orm");
    const set = (id: string, v: object) => withTenant(shop.tenantId, (tx) => tx.update(customers).set(v).where(eq(customers.id, id)));
    await set(handset.id, { phoneVerifiedAt: new Date() });
    await set(holder.id, { phoneConfirmedAt: new Date() });
    await set(both.id, { phoneVerifiedAt: new Date(), phoneConfirmedAt: new Date() });

    const { entries } = await listCustomerDirectory(shop.tenantId);
    expect(Object.fromEntries(entries.map((e) => [e.name, e.phoneCheck]))).toEqual({
      handset: "verified", both: "verified", holder: "confirmed_by_account_holder", neither: "none",
    });
    await order(shop, { name: "Guest", phone: "01112345678" });
    const guest = (await listCustomerDirectory(shop.tenantId, { search: "Guest" })).entries[0];
    expect(guest.phoneCheck).toBe("none");
  });
});

describe("a customer's detail", () => {
  it("pages through a long order history while the totals cover all of it", async () => {
    const shop = await seedShop("dir-29");
    const ahmed = await registerCustomer(shop.tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    for (let i = 1; i <= 5; i++) {
      await order(shop, { name: "Ahmed", phone: "01012345678", total: "10", customerId: ahmed.id, placedAt: daysAgo(i) });
      await order(shop, { name: "Mona", phone: "01112345678", total: "20", placedAt: daysAgo(i) });
    }
    const guestRef = (await listCustomerDirectory(shop.tenantId, { search: "Mona" })).entries[0].ref;

    const pages = [1, 2, 3, 4].map((page) => ({ page, pageSize: 2 }));
    const registered = await Promise.all(pages.map((p) => getRegisteredCustomerDetail(shop.tenantId, ahmed.id, p)));
    expect(registered.map((d) => d!.orders.map((o) => o.orderNumber))).toEqual([[1, 3], [5, 7], [9], []]);
    expect(registered[0]).toMatchObject({ totals: { orderCount: 5, orderValue: "50.00" }, orderPage: { page: 1, pageSize: 2, pageCount: 3 } });
    expect(registered[3]!.totals.orderCount).toBe(5);

    const guest = await Promise.all(pages.map((p) => getGuestCustomerDetail(shop.tenantId, guestRef, p)));
    expect(guest.map((d) => d!.orders.length)).toEqual([2, 2, 1, 0]);
    expect(guest[2]).toMatchObject({ totals: { orderCount: 5, orderValue: "100.00" }, orderPage: { page: 3, pageCount: 3 }, guest: { name: "Mona" } });
    // Nonsense paging is clamped, not an error.
    const odd = await getRegisteredCustomerDetail(shop.tenantId, ahmed.id, { page: 1e308, pageSize: 1e9 });
    expect(odd!.orders).toEqual([]);
    expect(odd!.orderPage.pageSize).toBeLessThanOrEqual(100);
  });

  it("shows a registered customer's orders, newest first, with totals", async () => {
    const shop = await seedShop("dir-30");
    const ahmed = await registerCustomer(shop.tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123", phone: "01012345678" });
    await order(shop, { name: "Ahmed", phone: "01012345678", total: "80", customerId: ahmed.id, placedAt: daysAgo(3) });
    await order(shop, { name: "Ahmed", phone: "01012345678", total: "20", customerId: ahmed.id, placedAt: daysAgo(1), status: "cancelled" });
    await order(shop, { name: "Someone else", phone: "01199999999", total: "999" });

    const detail = await getRegisteredCustomerDetail(shop.tenantId, ahmed.id);
    expect(detail?.customer).toMatchObject({ id: ahmed.id, name: "Ahmed", email: "ahmed@x.com", status: "active" });
    expect(detail?.orders.map((o) => [o.orderNumber, o.total, o.status])).toEqual([[2, "20", "cancelled"], [1, "80", "completed"]]);
    expect(detail?.totals).toMatchObject({ orderCount: 2, orderValue: "80.00" });
  });

  it("points from a registered customer to guest orders placed with the same number", async () => {
    const shop = await seedShop("dir-31");
    const ahmed = await registerCustomer(shop.tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123", phone: "010 1234 5678" });
    const asGuest = await order(shop, { name: "Ahmed", phone: "+201012345678", placedAt: daysAgo(40) });
    const detail = await getRegisteredCustomerDetail(shop.tenantId, ahmed.id);
    expect(detail?.guestOrders).toEqual({ count: 1, ref: asGuest.id });

    const nobody = await registerCustomer(shop.tenantId, { name: "Sara", email: "sara@x.com", password: "secret-123" });
    expect((await getRegisteredCustomerDetail(shop.tenantId, nobody.id))?.guestOrders).toEqual({ count: 0, ref: null });
  });

  it("shows every order a guest placed with that number, opened from any one of them", async () => {
    const shop = await seedShop("dir-32");
    const first = await order(shop, { name: "Mona", phone: "01012345678", total: "100", placedAt: daysAgo(9) });
    const second = await order(shop, { name: "Mona Hassan", phone: "+201012345678", total: "50", placedAt: daysAgo(1) });
    await order(shop, { name: "Omar", phone: "01112345678", total: "10" });

    for (const opened of [first.id, second.id]) {
      const detail = await getGuestCustomerDetail(shop.tenantId, opened);
      expect(detail?.guest).toMatchObject({ name: "Mona Hassan", phone: "+201012345678" });
      expect(detail?.orders.map((o) => o.id)).toEqual([second.id, first.id]);
      expect(detail?.totals).toMatchObject({ orderCount: 2, orderValue: "150.00" });
    }
  });

  it("tells a guest's page when an account exists with the same number", async () => {
    const shop = await seedShop("dir-33");
    const guestOrder = await order(shop, { name: "Ahmed", phone: "01012345678" });
    expect((await getGuestCustomerDetail(shop.tenantId, guestOrder.id))?.account).toBeNull();
    const ahmed = await registerCustomer(shop.tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123", phone: "01012345678" });
    expect((await getGuestCustomerDetail(shop.tenantId, guestOrder.id))?.account).toEqual({ id: ahmed.id, name: "Ahmed" });
  });

  it("finds nothing for an unknown id, a malformed id, a till walk-in, or another shop's customer", async () => {
    const roma = await seedShop("dir-34");
    const nobio = await seedShop("dir-34b");
    const ahmed = await registerCustomer(roma.tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    const guestOrder = await order(roma, { name: "Mona", phone: "01012345678" });
    const walkIn = await order(roma, { name: "Walk-in", phone: "000000000", channel: "pos" });
    const accountOrder = await order(roma, { name: "Ahmed", phone: "01055555555", customerId: ahmed.id });

    expect(await getRegisteredCustomerDetail(roma.tenantId, randomUUID())).toBeNull();
    expect(await getRegisteredCustomerDetail(roma.tenantId, "not-a-uuid")).toBeNull();
    expect(await getRegisteredCustomerDetail(nobio.tenantId, ahmed.id)).toBeNull();
    expect(await getGuestCustomerDetail(roma.tenantId, "not-a-uuid")).toBeNull();
    expect(await getGuestCustomerDetail(nobio.tenantId, guestOrder.id)).toBeNull();
    expect(await getGuestCustomerDetail(roma.tenantId, walkIn.id)).toBeNull();
    // An account holder's order is not a guest's.
    expect(await getGuestCustomerDetail(roma.tenantId, accountOrder.id)).toBeNull();
  });
});
