import { describe, it, expect, vi } from "vitest";
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { seedOrderingTenant, insertOrders, type OrderingFixture } from "@/server/ordering/test-helpers";
import { GET } from "./route";

// The CSV itself is tested in src/server/ordering/export.test.ts. THIS file
// pins the route: the orders:export gate, the audit event, and the headers.

let state: { ctx: unknown; denied: NextResponse | null } = { ctx: null, denied: null };
const seenPermissions: string[] = [];

vi.mock("@/app/dashboard/orders-permission", () => ({
  resolveOrdersContext: async (permission: string) => {
    seenPermissions.push(permission);
    return state.denied ? { ctx: null, denied: state.denied } : { ctx: state.ctx, denied: null };
  },
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest" }) }));

function signIn(f: OrderingFixture) {
  state = {
    denied: null,
    ctx: { tenantId: f.tenantId, user: { id: f.userId }, roleKeys: ["manager"], tenant: { timezone: "Africa/Cairo" } },
  };
}
const exportsLogged = (tenantId: string) =>
  withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "data.exported")));

describe("GET /api/dashboard/orders/export", () => {
  it("streams the filtered orders as a CSV download and logs the export", async () => {
    const f = await seedOrderingTenant("exp-route-1");
    signIn(f);
    await insertOrders(f, [{ customerName: "منى حسن", status: "pending" }, { customerName: "Completed One", status: "completed" }]);

    const res = await GET(new Request("http://app.test/api/dashboard/orders/export?status=pending&q=%D9%85%D9%86%D9%89"));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="orders-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-export-truncated")).toBe("false");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const text = bytes.toString("utf8");
    expect(text).toContain("منى حسن");
    expect(text).not.toContain("Completed One");

    const logged = await exportsLogged(f.tenantId);
    expect(logged).toHaveLength(1);
    expect(logged[0].actorUserId).toBe(f.userId);
    expect(logged[0].metadata).toMatchObject({ truncated: false, filters: { statuses: ["pending"], hasSearchTerm: true } });
    expect(seenPermissions.at(-1)).toBe("orders:export");
  });

  it("refuses a user without orders:export and logs nothing", async () => {
    const f = await seedOrderingTenant("exp-route-2");
    await insertOrders(f, [{ customerName: "Secret Customer" }]);
    state = { ctx: null, denied: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };

    const res = await GET(new Request("http://app.test/api/dashboard/orders/export"));

    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("Secret Customer");
    expect(await exportsLogged(f.tenantId)).toEqual([]);
  });
});
