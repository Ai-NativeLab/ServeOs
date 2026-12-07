import { describe, it, expect } from "vitest";
import { searchOrders, parseOrderSearchParams } from "./search";
import { seedOrderingTenant, insertOrders } from "./test-helpers";

const TZ = "Africa/Cairo";
const at = (iso: string) => new Date(iso);

/** Walks every page and returns all order numbers, in list order. */
async function allNumbers(tenantId: string, filters: Parameters<typeof searchOrders>[1], limit = 50): Promise<number[]> {
  const out: number[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard++) {
    const page = await searchOrders(tenantId, filters, { cursor: cursor ?? undefined, limit, timezone: TZ });
    out.push(...page.rows.map((r) => r.orderNumber));
    if (!page.nextCursor) return out;
    cursor = page.nextCursor;
  }
  throw new Error("pagination did not terminate");
}

describe("searchOrders", () => {
  it("reaches orders beyond the newest 100, newest first, in non-overlapping pages", async () => {
    const f = await seedOrderingTenant("so-deep");
    await insertOrders(f, Array.from({ length: 130 }, (_, i) => ({
      placedAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
    })));

    const first = await searchOrders(f.tenantId, {}, { timezone: TZ });
    expect(first.rows).toHaveLength(50);
    expect(first.rows[0].orderNumber).toBe(130);
    expect(first.nextCursor).not.toBeNull();

    const numbers = await allNumbers(f.tenantId, {});
    expect(numbers).toEqual(Array.from({ length: 130 }, (_, i) => 130 - i));
  });

  it("pages cleanly through orders placed at the same instant", async () => {
    const f = await seedOrderingTenant("so-tie");
    const same = at("2026-03-01T10:00:00.123Z");
    await insertOrders(f, Array.from({ length: 25 }, () => ({ placedAt: same })));
    const numbers = await allNumbers(f.tenantId, {}, 10);
    expect(numbers).toHaveLength(25);
    expect(new Set(numbers).size).toBe(25);
  });

  it("finds by customer name (case-insensitive, contains, Arabic), by phone and by order number", async () => {
    const f = await seedOrderingTenant("so-q");
    await insertOrders(f, [
      { customerName: "Mona Hassan", customerPhone: "01011112222" },
      { customerName: "Ahmed Ali", customerPhone: "+201033334444" },
      { customerName: "محمد علي", customerPhone: "01055556666" },
    ]);
    expect(await allNumbers(f.tenantId, { q: "hassan" })).toEqual([1]);
    expect(await allNumbers(f.tenantId, { q: "محمد" })).toEqual([3]);
    expect(await allNumbers(f.tenantId, { q: "3333" })).toEqual([2]);
    expect(await allNumbers(f.tenantId, { q: "+20 103 333 4444" })).toEqual([2]);
    // Arabic-Indic digits are the same number.
    expect(await allNumbers(f.tenantId, { q: "٠١٠٥٥٥٥٦٦٦٦" })).toEqual([3]);
    // A bare number is an order number first — and still a phone fragment.
    expect(await allNumbers(f.tenantId, { q: "2" })).toEqual(expect.arrayContaining([2]));
    expect(await allNumbers(f.tenantId, { q: "#3" })).toEqual([3]);
  });

  it("matches a phone typed in international form against one stored in local form, and the reverse", async () => {
    const f = await seedOrderingTenant("so-intl");
    await insertOrders(f, [
      { customerName: "EG local", customerPhone: "01012345678" },
      { customerName: "SA intl", customerPhone: "+966512345678" },
      { customerName: "SA local", customerPhone: "0598765432" },
      { customerName: "EG intl", customerPhone: "+201187654321" },
    ]);
    expect(await allNumbers(f.tenantId, { q: "+201012345678" })).toEqual([1]);
    expect(await allNumbers(f.tenantId, { q: "00201012345678" })).toEqual([1]);
    expect(await allNumbers(f.tenantId, { q: "0512345678" })).toEqual([2]);
    expect(await allNumbers(f.tenantId, { q: "+966 59 876 5432" })).toEqual([3]);
    expect(await allNumbers(f.tenantId, { q: "01187654321" })).toEqual([4]);
  });

  it("treats LIKE wildcards in the search term as literal characters", async () => {
    const f = await seedOrderingTenant("so-like");
    await insertOrders(f, [{ customerName: "100% Juice Bar" }, { customerName: "Plain Name" }, { customerName: "under_score" }]);
    expect(await allNumbers(f.tenantId, { q: "%" })).toEqual([1]);
    expect(await allNumbers(f.tenantId, { q: "_" })).toEqual([3]);
  });

  it("never returns another tenant's orders", async () => {
    const a = await seedOrderingTenant("so-iso-a");
    const b = await seedOrderingTenant("so-iso-b");
    await insertOrders(a, [{ customerName: "Shared Name" }]);
    await insertOrders(b, [{ customerName: "Shared Name" }, { customerName: "Shared Name" }]);
    expect(await allNumbers(a.tenantId, { q: "shared" })).toEqual([1]);
    expect((await allNumbers(b.tenantId, {})).sort()).toEqual([1, 2]);
  });
});

describe("searchOrders filters", () => {
  it("filters by status (several at once), channel, payment status and method, fulfilment type", async () => {
    const f = await seedOrderingTenant("so-f1");
    await insertOrders(f, [
      { placedAt: at("2026-02-01T10:00:00Z"), status: "pending", channel: "web", paymentStatus: "unpaid", paymentMethod: "cash", fulfillmentType: "pickup" },
      { placedAt: at("2026-02-01T11:00:00Z"), status: "confirmed", channel: "whatsapp", paymentStatus: "pending_verification", paymentMethod: "instapay", fulfillmentType: "delivery" },
      { placedAt: at("2026-02-01T12:00:00Z"), status: "preparing", channel: "pos", paymentStatus: "paid", paymentMethod: "cash", fulfillmentType: "pickup" },
      { placedAt: at("2026-02-01T13:00:00Z"), status: "completed", channel: "web", paymentStatus: "paid", paymentMethod: "vodafone_cash", fulfillmentType: "delivery" },
    ]);
    const t = f.tenantId;
    expect(await allNumbers(t, { statuses: ["confirmed", "preparing"] })).toEqual([3, 2]);
    expect(await allNumbers(t, { channel: "whatsapp" })).toEqual([2]);
    expect(await allNumbers(t, { paymentStatus: "paid" })).toEqual([4, 3]);
    expect(await allNumbers(t, { paymentMethod: "instapay" })).toEqual([2]);
    expect(await allNumbers(t, { fulfillmentType: "delivery" })).toEqual([4, 2]);
    // Filters combine with AND, and with the text term.
    expect(await allNumbers(t, { paymentStatus: "paid", channel: "web", q: "customer" })).toEqual([4]);
  });

  it("filters by branch", async () => {
    const f = await seedOrderingTenant("so-f2");
    const { createBranch } = await import("@/server/branches/service");
    const other = await createBranch(f.tenantId, { name: "Second" });
    await insertOrders(f, [{}, { branchId: other.id }]);
    expect(await allNumbers(f.tenantId, { branchId: other.id })).toEqual([2]);
  });

  it("filters by placed date as calendar days in the tenant's timezone, both ends inclusive", async () => {
    const f = await seedOrderingTenant("so-f3");
    // Cairo is UTC+2 in January: 2026-01-10 local runs 2026-01-09T22:00Z → 2026-01-10T22:00Z.
    await insertOrders(f, [
      { placedAt: at("2026-01-09T21:59:59Z") }, // 9th, 23:59 local
      { placedAt: at("2026-01-09T22:00:00Z") }, // 10th, 00:00 local
      { placedAt: at("2026-01-10T21:59:59Z") }, // 10th, 23:59 local
      { placedAt: at("2026-01-10T22:00:00Z") }, // 11th, 00:00 local
    ]);
    expect(await allNumbers(f.tenantId, { dateFrom: "2026-01-10", dateTo: "2026-01-10" })).toEqual([3, 2]);
    expect(await allNumbers(f.tenantId, { dateFrom: "2026-01-10" })).toEqual([4, 3, 2]);
    expect(await allNumbers(f.tenantId, { dateTo: "2026-01-09" })).toEqual([1]);
  });
});

describe("parseOrderSearchParams", () => {
  it("is empty for an empty query string", () => {
    expect(parseOrderSearchParams({})).toEqual({});
  });

  it("reads every filter from the query string", () => {
    const branchId = "11111111-1111-4111-8111-111111111111";
    const assignee = "22222222-2222-4222-8222-222222222222";
    expect(parseOrderSearchParams({
      q: "  mona ", status: ["pending", "confirmed"], from: "2026-01-01", to: "2026-01-31",
      channel: "whatsapp", payment: "paid", method: "instapay", type: "delivery", branch: branchId, assignee,
    })).toEqual({
      q: "mona", statuses: ["pending", "confirmed"], dateFrom: "2026-01-01", dateTo: "2026-01-31",
      channel: "whatsapp", paymentStatus: "paid", paymentMethod: "instapay", fulfillmentType: "delivery",
      branchId, assignee,
    });
    expect(parseOrderSearchParams({ assignee: "unassigned" })).toEqual({ assignee: "unassigned" });
  });

  it("expands the quick views into their statuses", () => {
    expect(parseOrderSearchParams({ view: "pending" })).toEqual({ statuses: ["pending"] });
    expect(parseOrderSearchParams({ view: "preparing" })).toEqual({ statuses: ["confirmed", "preparing"] });
    expect(parseOrderSearchParams({ view: "ready" })).toEqual({ statuses: ["ready", "out_for_delivery"] });
  });

  it("drops unknown and malformed values instead of passing them to SQL", () => {
    expect(parseOrderSearchParams({
      status: ["pending", "'; drop table orders; --"], channel: "fax", payment: "free", method: "barter",
      type: "teleport", branch: "not-a-uuid", assignee: "nobody", from: "yesterday", to: "2026-13-45", view: "nope",
    })).toEqual({ statuses: ["pending"] });
  });
});

describe("searchOrders row extras", () => {
  it("carries each order's staff-note count", async () => {
    const { addOrderNote } = await import("./notes");
    const f = await seedOrderingTenant("so-notes");
    const [withNotes] = await insertOrders(f, [{ placedAt: at("2026-02-02T10:00:00Z") }, { placedAt: at("2026-02-02T09:00:00Z") }]);
    await addOrderNote(f.tenantId, withNotes, { body: "one" }, { actorUserId: f.userId });
    await addOrderNote(f.tenantId, withNotes, { body: "two" }, { actorUserId: f.userId });
    const page = await searchOrders(f.tenantId, {}, { timezone: TZ });
    expect(page.rows.map((r) => r.noteCount)).toEqual([2, 0]);
  });
});

describe("orders.is_open (trigger-maintained)", () => {
  it("is true exactly for the statuses still in play, and follows a status change", async () => {
    const { withTenant } = await import("@/db/with-tenant");
    const { orders } = await import("./schema");
    const { eq } = await import("drizzle-orm");
    const f = await seedOrderingTenant("so-open");
    const statuses = ["pending", "confirmed", "preparing", "ready", "out_for_delivery", "completed", "rejected", "cancelled"] as const;
    const ids = await insertOrders(f, statuses.map((status) => ({ status })));
    const rows = await withTenant(f.tenantId, (tx) => tx.select({ status: orders.status, isOpen: orders.isOpen }).from(orders));
    expect(Object.fromEntries(rows.map((r) => [r.status, r.isOpen]))).toEqual({
      pending: true, confirmed: true, preparing: true, ready: true, out_for_delivery: true,
      completed: false, rejected: false, cancelled: false,
    });
    await withTenant(f.tenantId, (tx) => tx.update(orders).set({ status: "completed" }).where(eq(orders.id, ids[0])));
    const [after] = await withTenant(f.tenantId, (tx) => tx.select({ isOpen: orders.isOpen }).from(orders).where(eq(orders.id, ids[0])));
    expect(after.isOpen).toBe(false);
  });

  it("cannot be written false on an open order — the trigger owns it", async () => {
    const { withTenant } = await import("@/db/with-tenant");
    const { orders } = await import("./schema");
    const { eq } = await import("drizzle-orm");
    const f = await seedOrderingTenant("so-open-w");
    const [id] = await insertOrders(f, [{ status: "pending", isOpen: false }]);
    await withTenant(f.tenantId, (tx) => tx.update(orders).set({ isOpen: false }).where(eq(orders.id, id)));
    const [row] = await withTenant(f.tenantId, (tx) => tx.select({ isOpen: orders.isOpen }).from(orders).where(eq(orders.id, id)));
    expect(row.isOpen).toBe(true);
  });
});
