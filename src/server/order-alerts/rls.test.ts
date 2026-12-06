import { describe, it, expect } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { pushSubscriptions } from "./schema";

async function makeTenant(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "Owner" }).returning();
  return { t, u };
}

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
const holding = (tx: Tx, endpoint: string) => tx.execute(sql`select set_config('app.push_endpoint', ${endpoint}, true)`);
const row = (tenantId: string, userId: string, endpoint: string) => ({ tenantId, userId, endpoint, p256dh: "k", auth: "s" });

describe("push_subscriptions RLS", () => {
  it("isolates subscriptions per tenant and fails closed with no app.tenant_id", async () => {
    const a = await makeTenant("ps-a");
    const b = await makeTenant("ps-b");
    await withTenant(a.t.id, (tx) => tx.insert(pushSubscriptions).values(row(a.t.id, a.u.id, "https://push.example/a")));
    const mine = await withTenant(a.t.id, (tx) => tx.select().from(pushSubscriptions));
    const theirs = await withTenant(b.t.id, (tx) => tx.select().from(pushSubscriptions));
    const bare = await db.select().from(pushSubscriptions);
    expect(mine.length).toBe(1);
    expect(theirs.length).toBe(0);
    expect(bare.length).toBe(0);
  });

  it("refuses a row written under another tenant's context", async () => {
    const a = await makeTenant("ps-c");
    const b = await makeTenant("ps-d");
    await expect(withTenant(b.t.id, (tx) =>
      tx.insert(pushSubscriptions).values(row(a.t.id, a.u.id, "https://push.example/x")),
    )).rejects.toThrow();
  });

  it("allows one endpoint exactly one row across ALL tenants", async () => {
    const a = await makeTenant("ps-e");
    const b = await makeTenant("ps-f");
    await withTenant(a.t.id, (tx) => tx.insert(pushSubscriptions).values(row(a.t.id, a.u.id, "https://push.example/shared")));
    await expect(withTenant(b.t.id, (tx) =>
      tx.insert(pushSubscriptions).values(row(b.t.id, b.u.id, "https://push.example/shared")),
    )).rejects.toThrow();
  });

  it("lets a transaction that presents the endpoint reach that one row in another tenant — and nothing else", async () => {
    const a = await makeTenant("ps-g");
    const b = await makeTenant("ps-h");
    await withTenant(a.t.id, (tx) => tx.insert(pushSubscriptions).values([
      row(a.t.id, a.u.id, "https://push.example/the-device"),
      row(a.t.id, a.u.id, "https://push.example/another-device"),
    ]));

    const seen = await withTenant(b.t.id, async (tx) => {
      await holding(tx, "https://push.example/the-device");
      return tx.select().from(pushSubscriptions);
    });
    expect(seen.map((r) => r.endpoint)).toEqual(["https://push.example/the-device"]);

    await withTenant(b.t.id, async (tx) => {
      await holding(tx, "https://push.example/the-device");
      await tx.delete(pushSubscriptions);
    });
    const left = await withTenant(a.t.id, (tx) => tx.select().from(pushSubscriptions));
    expect(left.map((r) => r.endpoint)).toEqual(["https://push.example/another-device"]);
  });

  it("presenting an endpoint never lets a row be written into, or left in, a tenant that is not the caller's", async () => {
    const a = await makeTenant("ps-i");
    const b = await makeTenant("ps-j");
    await withTenant(a.t.id, (tx) => tx.insert(pushSubscriptions).values(row(a.t.id, a.u.id, "https://push.example/d")));
    // B holds the endpoint: it may take the row over, but only INTO tenant B.
    await expect(withTenant(b.t.id, async (tx) => {
      await holding(tx, "https://push.example/d");
      await tx.update(pushSubscriptions).set({ p256dh: "tampered" });
    })).rejects.toThrow();
    await expect(withTenant(b.t.id, async (tx) => {
      await holding(tx, "https://push.example/new");
      await tx.insert(pushSubscriptions).values(row(a.t.id, a.u.id, "https://push.example/new"));
    })).rejects.toThrow();
    const [untouched] = await withTenant(a.t.id, (tx) => tx.select().from(pushSubscriptions));
    expect(untouched.p256dh).toBe("k");
  });

  it("presenting some other endpoint reveals nothing", async () => {
    const a = await makeTenant("ps-k");
    await withTenant(a.t.id, (tx) => tx.insert(pushSubscriptions).values(row(a.t.id, a.u.id, "https://push.example/d")));
    const bare = await db.transaction(async (tx) => {
      await holding(tx, "https://push.example/other");
      return tx.select().from(pushSubscriptions);
    });
    expect(bare).toEqual([]);
  });
});
