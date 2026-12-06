import { describe, it, expect } from "vitest";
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

describe("push_subscriptions RLS", () => {
  it("isolates subscriptions per tenant and fails closed with no app.tenant_id", async () => {
    const a = await makeTenant("ps-a");
    const b = await makeTenant("ps-b");
    await withTenant(a.t.id, (tx) =>
      tx.insert(pushSubscriptions).values({
        tenantId: a.t.id, userId: a.u.id, endpoint: "https://push.example/a", p256dh: "k", auth: "s",
      }),
    );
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
      tx.insert(pushSubscriptions).values({
        tenantId: a.t.id, userId: a.u.id, endpoint: "https://push.example/x", p256dh: "k", auth: "s",
      }),
    )).rejects.toThrow();
  });
});
