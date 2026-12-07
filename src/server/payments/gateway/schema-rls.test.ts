import { describe, it, expect } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { users } from "@/server/auth/schema";
import { orders } from "@/server/ordering/schema";
import { paymentGatewayConfigs, paymentAttempts, paymentGatewayEvents, gatewayRefundAttempts, paymentGatewayAccounts } from "./schema";

async function makeTenantWithOrder(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: slug, country: "EG" }).returning();
  const [u] = await db.insert(users).values({ email: `${slug}@example.com`, name: slug, passwordHash: "x" }).returning();
  const order = await withTenant(t.id, async (tx) => {
    const [b] = await tx.insert(branches).values({ tenantId: t.id, name: "Main" }).returning();
    const [o] = await tx.insert(orders).values({
      tenantId: t.id, branchId: b.id, orderNumber: 1, fulfillmentType: "pickup", customerName: "C", customerPhone: "01000000000",
      subtotal: "10.00", vatRateSnapshot: "0", vatAmount: "0.00", total: "10.00", statusToken: `${slug}-tok`,
    }).returning();
    return o;
  });
  return { tenant: t, user: u, order };
}

describe("gateway tables RLS", () => {
  it("isolates every tenant-scoped gateway table and fails closed without app.tenant_id", async () => {
    const a = await makeTenantWithOrder("gw-rls-a");
    const b = await makeTenantWithOrder("gw-rls-b");

    await withTenant(a.tenant.id, async (tx) => {
      await tx.insert(paymentGatewayConfigs).values({
        tenantId: a.tenant.id, provider: "paymob", mode: "test", merchantAccountId: "1", publicKey: "pk", credentialsCiphertext: "v1:x",
      });
      await tx.insert(paymentAttempts).values({
        tenantId: a.tenant.id, orderId: a.order.id, provider: "paymob", method: "card", amount: "10.00", amountMinor: 1000,
        currency: "EGP", gatewayOrderId: "1", payerEmail: "p@example.com",
      });
      await tx.insert(paymentGatewayEvents).values({
        tenantId: a.tenant.id, provider: "paymob", eventKey: "1:x", kind: "payment", signatureValid: true, rawPayload: {},
      });
      await tx.insert(gatewayRefundAttempts).values({
        tenantId: a.tenant.id, orderId: a.order.id, clientRefundId: "r1", kind: "refund", provider: "paymob",
        amount: "1.00", amountMinor: 100, requestedByUserId: a.user.id,
      });
    });

    for (const table of [paymentGatewayConfigs, paymentAttempts, paymentGatewayEvents, gatewayRefundAttempts]) {
      const mine = await withTenant(a.tenant.id, (tx) => tx.select().from(table));
      const theirs = await withTenant(b.tenant.id, (tx) => tx.select().from(table));
      const bare = await db.select().from(table);
      expect(mine.length).toBe(1);
      expect(theirs.length).toBe(0);
      expect(bare.length).toBe(0);
    }

    // A tenant cannot write a row that names another tenant.
    await expect(withTenant(b.tenant.id, (tx) => tx.insert(paymentGatewayEvents).values({
      tenantId: a.tenant.id, provider: "paymob", eventKey: "2:x", kind: "payment", signatureValid: true, rawPayload: {},
    }))).rejects.toThrow();
  });

  it("keeps webhook routing control-plane: readable without a tenant, one account per tenant and per provider account", async () => {
    const a = await makeTenantWithOrder("gw-route-a");
    const b = await makeTenantWithOrder("gw-route-b");
    await db.insert(paymentGatewayAccounts).values({ provider: "paymob", merchantAccountId: "164295", tenantId: a.tenant.id });
    expect((await db.select().from(paymentGatewayAccounts)).length).toBe(1);
    await expect(db.insert(paymentGatewayAccounts).values({ provider: "paymob", merchantAccountId: "164295", tenantId: b.tenant.id })).rejects.toThrow();
    // And it carries no column that could hold a secret.
    const { rows } = await db.execute<{ column_name: string }>(sql`
      select column_name from information_schema.columns where table_name = 'payment_gateway_accounts' order by column_name`);
    expect(rows.map((r) => r.column_name)).toEqual(["created_at", "disconnected_at", "id", "merchant_account_id", "provider", "tenant_id"]);
  });
});
