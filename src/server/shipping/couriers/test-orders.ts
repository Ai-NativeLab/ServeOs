import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { placeOrder } from "@/server/ordering/service";
import { orders, type Order } from "@/server/ordering/schema";
import { connectCourier, getCourierAccount } from "./accounts";
import { shipments } from "./schema";
import { seedFinishedGood } from "@/server/inventory/test-helpers";
import { onlineStore } from "./test-helpers";

export const shopperAddress = { governorate: "Giza", city: "Dokki", street: "12 Tahrir St" };

/** An online store with one placed (pending) shipped order and the fake courier connected. */
export async function storeWithShippedOrder(slug: string, opts: { quantity?: number; stock?: number } = {}) {
  const s = await onlineStore(slug);
  // Tracked stock must exist BEFORE the order, so placeOrder deducts it through the ledger.
  const stock = opts.stock === undefined ? null : await seedFinishedGood(s.tenantId, { branchId: s.branch.id, productId: s.shirt.id, onHand: opts.stock });
  const res = await placeOrder(s.tenantId, {
    branchId: s.branch.id, fulfillmentType: "shipping", customerName: "Ahmed Ali", customerPhone: "01012345678",
    shippingZoneId: s.zone.id, shippingAddress: shopperAddress,
    lines: [{ productId: s.shirt.id, quantity: opts.quantity ?? 1, selectedOptionIds: [] }],
  });
  await connectCourier(s.tenantId, { courier: "fake", fields: { apiKey: "fake-key-1234" } });
  return { ...s, orderId: res.orderId, stock };
}

/**
 * An order already handed to the fake courier, set up directly in the
 * database (status awaiting_pickup + an active shipment) so the courier-update
 * tests do not depend on the send path they are not testing.
 */
export async function shippedOrder(slug: string, opts: { channel?: Order["channel"]; paymentStatus?: Order["paymentStatus"]; quantity?: number; stock?: number } = {}) {
  const s = await storeWithShippedOrder(slug, { quantity: opts.quantity, stock: opts.stock });
  const account = await getCourierAccount(s.tenantId, "fake");
  const tracking = `FAKE-${slug}`;
  await withTenant(s.tenantId, async (tx) => {
    const [o] = await tx.update(orders).set({
      status: "awaiting_pickup", ...(opts.channel ? { channel: opts.channel } : {}), ...(opts.paymentStatus ? { paymentStatus: opts.paymentStatus } : {}),
    }).where(eq(orders.id, s.orderId)).returning();
    await tx.insert(shipments).values({
      tenantId: s.tenantId, orderId: s.orderId, courierAccountId: account.id, courier: "fake",
      courierShipmentId: `fake_${slug}`, trackingNumber: tracking, codAmount: opts.paymentStatus === "paid" ? "0.00" : o.total,
      // Handed over a while ago: old enough for the poller's minimum age (review item 8).
      createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
    });
  });
  return { ...s, tracking, account };
}
