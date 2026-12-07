import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch } from "@/server/branches/service";
import { missedOrders } from "@/server/missed-orders";
import { POST } from "./route";

const post = (body: unknown) => POST(new NextRequest("http://localhost/api/missed-orders", {
  method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" },
}));

describe("POST /api/missed-orders (G5, #228)", () => {
  it("keeps the checkout's snapshot, answers 204 whatever happens, and never takes a server reason from the page", async () => {
    const [t] = await db.insert(tenants).values({ slug: "mo-api", name: "T", country: "EG", status: "active" }).returning();
    await seedDefaultPlans();
    await startTrial(t.id, "pro");
    const branch = await createBranch(t.id, { name: "Main" });
    const snap = {
      slug: "mo-api", branchId: branch.id, reason: "refused", reasonDetail: "area_address", customerName: "Mona",
      customerPhone: "01012345678", whatsappConsent: false,
      lines: [{ productId: "p-1", quantity: 1, selectedOptionIds: [], nameEn: "Pie", nameAr: "فطيرة", unitPrice: 10 }],
      formValues: { fulfillmentType: "delivery" }, source: { locale: "en", sessionId: "s" },
    };
    expect((await post(snap)).status).toBe(204);
    expect((await post("not json")).status).toBe(204);
    expect((await post({ ...snap, slug: "nope" })).status).toBe(204);
    expect((await post({ ...snap, customerPhone: "" })).status).toBe(204);
    const rows = await withTenant(t.id, (tx) => tx.select().from(missedOrders));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: "abandoned", reasonDetail: "area_address", customerName: "Mona" });
  });
});
