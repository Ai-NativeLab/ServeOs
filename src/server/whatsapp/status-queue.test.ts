import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { eq } from "drizzle-orm";
import { whatsappStatusQueue, whatsappAccounts } from "./schema";
import { seedWhatsappContext } from "./test-helpers";

async function actor(tenantId: string, slug: string) {
  const [u] = await db.insert(users).values({
    tenantId, name: "Staff", email: `st-${slug}@x.com`, status: "active",
  }).returning();
  return u.id;
}

const place = (tenantId: string, branchId: string, productId: string, channel: "whatsapp" | "web") =>
  placeOrder(tenantId, {
    branchId, fulfillmentType: "pickup", customerName: "Ahmed", customerPhone: "+201111111111",
    channel, lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
  });

describe("whatsapp status queue", () => {
  it("enqueues one message per announcing transition of a whatsapp order", async () => {
    const { tenantId, branchId, productId } = await seedWhatsappContext();
    const userId = await actor(tenantId, "sq1");
    const order = await place(tenantId, branchId, productId, "whatsapp");

    await transitionStatus(tenantId, order.orderId, "confirmed", userId);
    await transitionStatus(tenantId, order.orderId, "preparing", userId); // silent status
    await transitionStatus(tenantId, order.orderId, "ready", userId);

    const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.status)).toEqual(["queued", "queued"]);
    expect(rows[0].waId).toBe("201111111111"); // customerPhone minus the plus
    expect(rows.map((r) => r.body).join(" ")).toMatch(/confirmed/i);
    expect(rows.map((r) => r.body).join(" ")).toMatch(/ready/i);
  });

  // The contract used to be "the channel": only WhatsApp-origin orders were
  // announced. #218 widens it to any order whose customer can be reached on a
  // number the tenant has actually connected — so the two tests that replace
  // the old "never for web or pos" one pin BOTH halves of the new contract.
  it("enqueues for a web order when the tenant has a connected number", async () => {
    const { tenantId, branchId, productId } = await seedWhatsappContext();
    const userId = await actor(tenantId, "sq2");
    const order = await placeOrder(tenantId, {
      branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
      channel: "web", lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
    });
    await transitionStatus(tenantId, order.orderId, "confirmed", userId);

    const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(rows).toHaveLength(1);
    expect(rows[0].waId).toBe("201012345678"); // national form -> WhatsApp's bare international digits
    expect(rows[0].event).toBe("confirmed");
    expect(rows[0].body).toMatch(/confirmed/i);
  });

  it("enqueues for a POS order that carries a real customer phone", async () => {
    const { tenantId, branchId, productId } = await seedWhatsappContext();
    const userId = await actor(tenantId, "sq3");
    const order = await placeOrder(tenantId, {
      branchId, fulfillmentType: "pickup", customerName: "Omar", customerPhone: "+201112345678",
      channel: "pos", lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
    });
    await transitionStatus(tenantId, order.orderId, "confirmed", userId);

    const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(rows.map((r) => r.waId)).toEqual(["201112345678"]);
  });

  it("never enqueues for a POS walk-in sale — the sentinel phone reaches nobody", async () => {
    const { tenantId, branchId, productId } = await seedWhatsappContext();
    const userId = await actor(tenantId, "sq4");
    const order = await placeOrder(tenantId, {
      branchId, fulfillmentType: "pickup", customerName: "Walk-in", customerPhone: "000000000",
      channel: "pos", lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
    });
    await transitionStatus(tenantId, order.orderId, "confirmed", userId);

    const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(rows).toHaveLength(0);
  });

  it("never enqueues when the tenant has no connected number, on any channel", async () => {
    const { tenantId, branchId, productId } = await seedWhatsappContext();
    await db.update(whatsappAccounts).set({ status: "disconnected" }).where(eq(whatsappAccounts.tenantId, tenantId));
    const userId = await actor(tenantId, "sq5");

    for (const channel of ["web", "pos", "whatsapp"] as const) {
      const order = await placeOrder(tenantId, {
        branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "+201012345678",
        channel, lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      });
      await transitionStatus(tenantId, order.orderId, "confirmed", userId);
    }

    const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(rows).toHaveLength(0);
  });
});
