import { describe, it, expect } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { dailyLimitCountQuery } from "./enforce";
import { customerHistoryQuery } from "./history";
import { seedProtectionStore } from "./test-helpers";

/**
 * The two order-protection queries on `orders` use their indexes (review fix).
 * Under FORCE row-level security a condition that calls customer_phone_key()
 * — not LEAKPROOF — can never be an index condition, so the queries reach the
 * index through the stored number's spellings (plain text equality). The
 * store gets 4,000 orders over 400 numbers and fresh statistics, so the
 * planner chooses as it would on a real store.
 */
async function storeWithOrders(slug: string) {
  const s = await seedProtectionStore(slug);
  await withTenant(s.t.id, (tx) => tx.execute(sql`
    insert into orders (tenant_id, branch_id, order_number, fulfillment_type, customer_name, customer_phone,
      subtotal, vat_rate_snapshot, vat_amount, total, status_token, placed_at, status, channel)
    select ${s.t.id}, ${s.branch.id}, g, 'pickup', 'C', '010' || lpad((g % 400)::text, 8, '0'), 10, 0, 0, 10,
      gen_random_uuid()::text, now() - (g % 720) * interval '1 hour', 'completed', 'web'
    from generate_series(1, 4000) g`));
  await withTenant(s.t.id, (tx) => tx.execute(sql`
    insert into order_status_events (tenant_id, order_id, from_status, to_status)
    select tenant_id, id, null, 'pending' from orders`));
  await db.execute(sql`analyze orders`);
  await db.execute(sql`analyze order_status_events`);
  return s;
}

async function plan(tenantId: string, build: (tx: Tx) => { getSQL(): ReturnType<typeof sql> }): Promise<string[]> {
  return withTenant(tenantId, async (tx) => {
    const res = await tx.execute(sql`explain ${build(tx).getSQL()}`);
    return (res.rows as Array<Record<string, string>>).map((r) => r["QUERY PLAN"]);
  });
}

describe("order-protection indexes", () => {
  it("the daily-limit count uses orders_tenant_phone_placed, with the number and the time range as index conditions", async () => {
    const { t } = await storeWithOrders("idx-limit");
    const lines = await plan(t.id, (tx) => dailyLimitCountQuery(tx, { key: "1000000042", timeZone: "Africa/Cairo", now: new Date() }));
    expect(lines.join("\n")).toContain("orders_tenant_phone_placed");
    const cond = lines.find((l) => l.includes("Index Cond")) ?? "";
    expect(cond).toContain("customer_phone = ANY");
    expect(cond).toContain("placed_at >");
  });

  it("the history query finds the number's orders by an index on it, and order_status_events_order serves the refusal check", async () => {
    const { t } = await storeWithOrders("idx-history");
    const lines = await plan(t.id, (tx) => customerHistoryQuery(tx, "1000000042", "00000000-0000-4000-8000-000000000001"));
    expect(lines.join("\n")).toMatch(/orders_tenant_phone_placed|orders_customer_phone/);
    expect(lines.find((l) => l.includes("Index Cond") && l.includes("customer_phone"))).toContain("customer_phone = ANY");
    expect(lines.join("\n")).toContain("order_status_events_order");
  });
});
