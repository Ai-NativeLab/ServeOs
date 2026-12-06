import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users, roles, userRoles } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { pushSubscriptions } from "./schema";
import { FakePushProvider, PushSubscriptionGoneError } from "./provider";
import {
  savePushSubscription, removePushSubscription, sendOrderPlacedPush, setOrderAlertsEnabled,
  InvalidPushSubscriptionError,
} from "./service";

type Role = "owner" | "manager" | "staff";

async function seed(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  const mkUser = async (name: string, roleKey: Role, status = "active") => {
    const [u] = await db.insert(users).values({ tenantId: t.id, name, status }).returning();
    const [r] = await db.insert(roles).values({ tenantId: t.id, key: roleKey, name: roleKey })
      .onConflictDoNothing().returning();
    const roleId = r?.id ?? (await withTenant(t.id, (tx) => tx.select().from(roles)))
      .find((x) => x.key === roleKey)!.id;
    await db.insert(userRoles).values({ userId: u.id, roleId });
    return u;
  };
  return { tenantId: t.id, mkUser };
}

const sub = (n: string) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: `p-${n}`, auth: `a-${n}` } });
const order = { orderId: "11111111-1111-4111-8111-111111111111", orderNumber: 7, customerName: "Ahmed", total: "230.00", fulfillmentType: "delivery" as const };

const subs = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(pushSubscriptions));
const audits = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(auditEvents));

describe("savePushSubscription", () => {
  it("stores one row per device and audits it", async () => {
    const { tenantId, mkUser } = await seed("oa-1");
    const owner = await mkUser("Owner", "owner");
    await savePushSubscription(tenantId, owner.id, { ...sub("phone"), userAgent: "UA" });
    await savePushSubscription(tenantId, owner.id, sub("laptop"));
    const rows = await subs(tenantId);
    expect(rows.map((r) => r.endpoint).sort()).toEqual(["https://push.example/laptop", "https://push.example/phone"]);
    expect((await audits(tenantId)).filter((a) => a.action === "push.subscribed")).toHaveLength(2);
  });

  it("re-subscribing the same browser replaces its row, handing it to the user now signed in", async () => {
    const { tenantId, mkUser } = await seed("oa-2");
    const owner = await mkUser("Owner", "owner");
    const manager = await mkUser("Manager", "manager");
    await savePushSubscription(tenantId, owner.id, sub("shared"));
    await savePushSubscription(tenantId, manager.id, { endpoint: sub("shared").endpoint, keys: { p256dh: "new", auth: "new" } });
    const rows = await subs(tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: manager.id, p256dh: "new", auth: "new" });
  });

  it("refuses an endpoint that is not an https URL, or a subscription without keys", async () => {
    const { tenantId, mkUser } = await seed("oa-3");
    const owner = await mkUser("Owner", "owner");
    await expect(savePushSubscription(tenantId, owner.id, { endpoint: "http://insecure.example/x", keys: { p256dh: "p", auth: "a" } }))
      .rejects.toThrow(InvalidPushSubscriptionError);
    await expect(savePushSubscription(tenantId, owner.id, { endpoint: "https://push.example/x", keys: { p256dh: "", auth: "a" } }))
      .rejects.toThrow(InvalidPushSubscriptionError);
    expect(await subs(tenantId)).toHaveLength(0);
  });
});

describe("removePushSubscription", () => {
  it("removes only the caller's own device", async () => {
    const { tenantId, mkUser } = await seed("oa-4");
    const owner = await mkUser("Owner", "owner");
    const manager = await mkUser("Manager", "manager");
    await savePushSubscription(tenantId, owner.id, sub("o"));
    await savePushSubscription(tenantId, manager.id, sub("m"));
    await removePushSubscription(tenantId, manager.id, sub("o").endpoint); // not theirs
    expect(await subs(tenantId)).toHaveLength(2);
    await removePushSubscription(tenantId, owner.id, sub("o").endpoint);
    expect((await subs(tenantId)).map((r) => r.userId)).toEqual([manager.id]);
    expect((await audits(tenantId)).filter((a) => a.action === "push.unsubscribed")).toHaveLength(1);
  });
});

describe("sendOrderPlacedPush", () => {
  it("pushes the order to every subscribed device of active order-handling staff", async () => {
    const { tenantId, mkUser } = await seed("oa-5");
    const owner = await mkUser("Owner", "owner");
    const staff = await mkUser("Staff", "staff");
    const gone = await mkUser("Left", "manager", "inactive");
    await savePushSubscription(tenantId, owner.id, sub("o1"));
    await savePushSubscription(tenantId, owner.id, sub("o2"));
    await savePushSubscription(tenantId, staff.id, sub("s"));
    await savePushSubscription(tenantId, gone.id, sub("g"));

    const provider = new FakePushProvider();
    const result = await sendOrderPlacedPush(tenantId, order, provider);

    expect(result).toEqual({ sent: 3, pruned: 0, failed: 0 });
    expect(provider.sent.map((s) => s.subscription.endpoint).sort())
      .toEqual(["https://push.example/o1", "https://push.example/o2", "https://push.example/s"]);
    expect(provider.sent[0].message).toEqual({
      title: "New order #7",
      body: "Ahmed · Delivery · 230.00",
      url: `/dashboard/orders/${order.orderId}`,
      tag: `order-${order.orderId}`,
    });
  });

  it("never reaches another tenant's devices", async () => {
    const a = await seed("oa-6a");
    const b = await seed("oa-6b");
    await savePushSubscription(a.tenantId, (await a.mkUser("A", "owner")).id, sub("a"));
    await savePushSubscription(b.tenantId, (await b.mkUser("B", "owner")).id, sub("b"));
    const provider = new FakePushProvider();
    await sendOrderPlacedPush(a.tenantId, order, provider);
    expect(provider.sent.map((s) => s.subscription.endpoint)).toEqual(["https://push.example/a"]);
  });

  it("drops a subscription the push service says is gone, and keeps the rest", async () => {
    const { tenantId, mkUser } = await seed("oa-7");
    const owner = await mkUser("Owner", "owner");
    await savePushSubscription(tenantId, owner.id, sub("dead"));
    await savePushSubscription(tenantId, owner.id, sub("alive"));
    const provider = new FakePushProvider();
    provider.failFor.set(sub("dead").endpoint, new PushSubscriptionGoneError());

    const result = await sendOrderPlacedPush(tenantId, order, provider);

    expect(result).toEqual({ sent: 1, pruned: 1, failed: 0 });
    expect((await subs(tenantId)).map((r) => r.endpoint)).toEqual(["https://push.example/alive"]);
  });

  it("keeps a subscription whose send failed for any other reason", async () => {
    const { tenantId, mkUser } = await seed("oa-8");
    const owner = await mkUser("Owner", "owner");
    await savePushSubscription(tenantId, owner.id, sub("flaky"));
    const provider = new FakePushProvider();
    provider.failFor.set(sub("flaky").endpoint, new Error("push service 503"));
    expect(await sendOrderPlacedPush(tenantId, order, provider)).toEqual({ sent: 0, pruned: 0, failed: 1 });
    expect(await subs(tenantId)).toHaveLength(1);
  });

  it("is a silent no-op when no provider is configured", async () => {
    const { tenantId, mkUser } = await seed("oa-9");
    await savePushSubscription(tenantId, (await mkUser("Owner", "owner")).id, sub("x"));
    expect(await sendOrderPlacedPush(tenantId, order, null)).toEqual({ sent: 0, pruned: 0, failed: 0 });
  });
});

describe("setOrderAlertsEnabled", () => {
  it("flips the user's own alert switch and audits it", async () => {
    const { tenantId, mkUser } = await seed("oa-10");
    const owner = await mkUser("Owner", "owner");
    expect(owner.orderAlertsEnabled).toBe(true); // on by default
    await setOrderAlertsEnabled(tenantId, owner.id, false);
    const [after] = await db.select().from(users).where(eq(users.id, owner.id));
    expect(after.orderAlertsEnabled).toBe(false);
    expect((await audits(tenantId)).filter((a) => a.action === "user.order_alerts_changed")).toHaveLength(1);
  });
});

describe("listNewOnlineOrders", () => {
  async function seedOrders(slug: string) {
    const { tenantId } = await seed(slug);
    const { branches } = await import("@/server/branches/schema");
    const { orders } = await import("@/server/ordering/schema");
    const [branch] = await withTenant(tenantId, (tx) => tx.insert(branches).values({ tenantId, name: "Main" }).returning());
    let n = 0;
    const mk = async (channel: "web" | "pos" | "whatsapp", placedAt: Date) => {
      n++;
      const [o] = await withTenant(tenantId, (tx) => tx.insert(orders).values({
        tenantId, branchId: branch.id, orderNumber: n, fulfillmentType: "pickup", status: "pending",
        channel, customerName: `C${n}`, customerPhone: "01000000000",
        subtotal: "100", vatRateSnapshot: "14", vatAmount: "14", deliveryFee: "0", total: "114.00",
        statusToken: `tok-${slug}-${n}`, placedAt,
      }).returning());
      return o;
    };
    return { tenantId, mk };
  }
  const NOW = new Date("2026-12-06T12:00:00Z");
  const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);

  it("with no cursor, returns only the just-placed orders as a baseline and the server's clock as the cursor", async () => {
    const { listNewOnlineOrders } = await import("./service");
    const { tenantId, mk } = await seedOrders("oa-f1");
    await mk("web", ago(3600));
    const recent = await mk("web", ago(10));
    const feed = await listNewOnlineOrders(tenantId, null, NOW);
    expect(feed.orders.map((o) => o.id)).toEqual([recent.id]);
    expect(feed.cursor).toBe(NOW.toISOString());
  });

  it("returns web and WhatsApp orders placed since the cursor, never POS sales", async () => {
    const { listNewOnlineOrders } = await import("./service");
    const { tenantId, mk } = await seedOrders("oa-f2");
    const cursor = ago(300);
    await mk("web", ago(900));
    const web = await mk("web", ago(120));
    const wa = await mk("whatsapp", ago(60));
    await mk("pos", ago(30));
    const feed = await listNewOnlineOrders(tenantId, cursor, NOW);
    expect(feed.orders.map((o) => o.id).sort()).toEqual([web.id, wa.id].sort());
    expect(feed.orders.find((o) => o.id === web.id)).toEqual({
      id: web.id, orderNumber: web.orderNumber, customerName: web.customerName, total: "114.00", fulfillmentType: "pickup",
    });
  });

  it("looks back past the cursor, so an order whose transaction committed after the last poll is not lost", async () => {
    const { listNewOnlineOrders } = await import("./service");
    const { tenantId, mk } = await seedOrders("oa-f3");
    const cursor = ago(8);
    // placed_at is stamped when the transaction STARTS; this one began before
    // the previous poll's cursor and committed after it.
    const slow = await mk("web", ago(20));
    const feed = await listNewOnlineOrders(tenantId, cursor, NOW);
    expect(feed.orders.map((o) => o.id)).toEqual([slow.id]);
  });

  it("is tenant-scoped", async () => {
    const { listNewOnlineOrders } = await import("./service");
    const a = await seedOrders("oa-f4a");
    const b = await seedOrders("oa-f4b");
    await a.mk("web", ago(5));
    expect((await listNewOnlineOrders(b.tenantId, null, NOW)).orders).toEqual([]);
  });
});
