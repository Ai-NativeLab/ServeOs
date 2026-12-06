import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { sql } from "drizzle-orm";
import { customers, customerTokens, customerOtpCodes, customerRateEvents } from "./schema";

async function seed(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", vertical: "restaurant" }).returning();
  return t.id;
}

describe("customers schema", () => {
  it("is invisible outside its tenant (FORCE RLS)", async () => {
    const a = await seed("cust-a");
    const b = await seed("cust-b");
    await withTenant(a, (tx) => tx.insert(customers).values({
      tenantId: a, name: "Ahmed", email: "ahmed@x.com", passwordHash: "h",
    }));
    expect(await withTenant(b, (tx) => tx.select().from(customers))).toHaveLength(0);
    expect(await withTenant(a, (tx) => tx.select().from(customers))).toHaveLength(1);
  });

  it("enforces one email per tenant but allows the same email at another shop", async () => {
    const a = await seed("cust-c");
    const b = await seed("cust-d");
    await withTenant(a, (tx) => tx.insert(customers).values({
      tenantId: a, name: "A", email: "same@x.com", passwordHash: "h",
    }));
    await expect(withTenant(a, (tx) => tx.insert(customers).values({
      tenantId: a, name: "A2", email: "same@x.com", passwordHash: "h",
    }))).rejects.toThrow();
    // The identical email registers cleanly at a different tenant (C1).
    await expect(withTenant(b, (tx) => tx.insert(customers).values({
      tenantId: b, name: "B", email: "same@x.com", passwordHash: "h",
    }))).resolves.toBeDefined();
  });
});

describe("customer_tokens schema", () => {
  it("is invisible outside its tenant (FORCE RLS), and a row cannot be written for another tenant", async () => {
    const a = await seed("tok-a");
    const b = await seed("tok-b");
    const [c] = await withTenant(a, (tx) => tx.insert(customers).values({
      tenantId: a, name: "A", email: "a@x.com", passwordHash: "h",
    }).returning());
    await withTenant(a, (tx) => tx.insert(customerTokens).values({
      tenantId: a, customerId: c.id, purpose: "password_reset", tokenHash: "h1",
      expiresAt: new Date(Date.now() + 60_000),
    }));
    expect(await withTenant(b, (tx) => tx.select().from(customerTokens))).toHaveLength(0);
    expect(await withTenant(a, (tx) => tx.select().from(customerTokens))).toHaveLength(1);
    // Outside withTenant RLS fails closed: no tenant, no rows.
    expect(await db.select().from(customerTokens)).toHaveLength(0);
    // WITH CHECK: tenant B's session cannot plant a token under tenant A.
    await expect(withTenant(b, (tx) => tx.insert(customerTokens).values({
      tenantId: a, customerId: c.id, purpose: "password_reset", tokenHash: "h2",
      expiresAt: new Date(Date.now() + 60_000),
    }))).rejects.toThrow();
  });
});

describe("customer_otp_codes schema", () => {
  it("is invisible outside its tenant (FORCE RLS), and a row cannot be written for another tenant", async () => {
    const a = await seed("otp-a");
    const b = await seed("otp-b");
    const [c] = await withTenant(a, (tx) => tx.insert(customers).values({
      tenantId: a, name: "A", email: "a@x.com", passwordHash: "h",
    }).returning());
    const row = {
      tenantId: a, customerId: c.id, channel: "email", destination: "1012345678", codeHash: "h",
      expiresAt: new Date(Date.now() + 60_000),
    };
    await withTenant(a, (tx) => tx.insert(customerOtpCodes).values(row));
    expect(await withTenant(b, (tx) => tx.select().from(customerOtpCodes))).toHaveLength(0);
    expect(await withTenant(a, (tx) => tx.select().from(customerOtpCodes))).toHaveLength(1);
    expect(await db.select().from(customerOtpCodes)).toHaveLength(0);
    await expect(withTenant(b, (tx) => tx.insert(customerOtpCodes).values(row))).rejects.toThrow();
  });
});

describe("customer_rate_events schema", () => {
  it("is invisible outside its tenant (FORCE RLS), and a row cannot be written for another tenant", async () => {
    const a = await seed("rate-a");
    const b = await seed("rate-b");
    const row = { tenantId: a, kind: "password_reset", ip: "1.1.1.1", targetHash: "h" };
    await withTenant(a, (tx) => tx.insert(customerRateEvents).values(row));
    expect(await withTenant(b, (tx) => tx.select().from(customerRateEvents))).toHaveLength(0);
    expect(await withTenant(a, (tx) => tx.select().from(customerRateEvents))).toHaveLength(1);
    expect(await db.select().from(customerRateEvents)).toHaveLength(0);
    await expect(withTenant(b, (tx) => tx.insert(customerRateEvents).values(row))).rejects.toThrow();
  });
});

describe("the database role the tests run as", () => {
  // RLS is bypassed by superusers and by roles with BYPASSRLS, so an isolation
  // test that passes under one of those proves nothing.
  it("is neither a superuser nor exempt from row-level security", async () => {
    const { rows } = await db.execute<{ rolsuper: boolean; rolbypassrls: boolean }>(
      sql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });
});
