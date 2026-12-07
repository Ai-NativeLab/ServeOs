/**
 * Test-only fixtures for deposits (#232). Imported by `*.test.ts` files only.
 *
 * The seeded store sells one product at 120.00 with Egypt's default 14% VAT on
 * top, so an order of one is 136.80; a 20% deposit is 27.36 → 27.00 and the
 * balance 109.80.
 */
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { placeOrder, type PlaceOrderInput } from "@/server/ordering/service";
import { orderPayments } from "@/server/pos/tender-schema";
import { auditEvents } from "@/server/audit/schema";
import { notifications } from "@/server/notifications/schema";
import { upsertOfflineMethod } from "@/server/payments/offline/methods";
import { seedGatewayTenant } from "@/server/payments/gateway/test-support";
import { startOrderPayment } from "@/server/payments/gateway/checkout";
import { paymentAttempts } from "@/server/payments/gateway/schema";
import { saveDepositPolicy } from "./policy";

export const ONE_ITEM_TOTAL = "136.80";
export const DEPOSIT_20 = "27.00";
export const BALANCE_20 = "109.80";

export async function seedDepositStore(opts: { percent?: number; enabled?: boolean; minOrderTotal?: string | null; pickup?: boolean; delivery?: boolean; policy?: boolean } = {}) {
  const s = await seedGatewayTenant();
  await upsertOfflineMethod(s.tenantId, { type: "instapay", label: "InstaPay", payToDetail: "store@instapay", enabled: true });
  if (opts.policy !== false) {
    await saveDepositPolicy({ tenantId: s.tenantId, userId: s.ownerId }, {
      enabled: opts.enabled ?? true, percent: opts.percent ?? 20, minOrderTotal: opts.minOrderTotal ?? null,
      appliesToPickup: opts.pickup ?? true, appliesToDelivery: opts.delivery ?? true,
    });
  }
  return s;
}

export type DepositSeed = Awaited<ReturnType<typeof seedDepositStore>>;

export function webOrder(s: DepositSeed, over: Partial<PlaceOrderInput> = {}): Promise<Awaited<ReturnType<typeof placeOrder>>> {
  return placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Ali", customerPhone: "01012345678",
    lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], paymentMethod: "card", ...over,
  });
}

/** A card deposit order with its payment started at the (scripted) gateway. */
export async function cardDepositOrder(s: DepositSeed) {
  const placed = await webOrder(s);
  await startOrderPayment(s.tenantId, { orderId: placed.orderId, payerEmail: "mona@example.com" });
  const [attempt] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, placed.orderId)));
  return { orderId: placed.orderId, attempt };
}

export async function orderState(tenantId: string, orderId: string) {
  return withTenant(tenantId, async (tx) => ({
    order: (await tx.select().from(orders).where(eq(orders.id, orderId)))[0],
    tenders: await tx.select().from(orderPayments).where(eq(orderPayments.orderId, orderId)),
    audits: await tx.select().from(auditEvents).where(eq(auditEvents.tenantId, tenantId)),
    alerts: await tx.select().from(notifications),
  }));
}
