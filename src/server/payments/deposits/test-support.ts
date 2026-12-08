/**
 * Test-only fixtures for deposits (#232). Imported by `*.test.ts` files only.
 *
 * The seeded store sells one product at 120.00 with Egypt's default 14% VAT on
 * top, so an order of one is 136.80; a 20% deposit is 27.36 → 27.00 and the
 * balance 109.80.
 */
import { eq } from "drizzle-orm";
import { db, pool } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { placeOrder, confirmOrderPayment, type PlaceOrderInput } from "@/server/ordering/service";
import { createPairingCode, redeemPairingCode, resolveDevice } from "@/server/pos/service";
import { openShift } from "@/server/pos/shifts";
import type { PosCashierContext } from "@/server/pos/require-cashier";
import { emptyFingerprint } from "@/server/audit/fingerprint";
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

/** An InstaPay deposit order the merchant has confirmed: 27.00 taken by hand, `partially_paid`. */
export async function confirmedOfflineDepositOrder(s: DepositSeed) {
  const placed = await webOrder(s, { paymentMethod: "instapay", paymentReference: `IP-${Math.random().toString(36).slice(2, 8)}` });
  await confirmOrderPayment(s.tenantId, placed.orderId, s.ownerId);
  return placed;
}

/** A paired till in the deposit store with the owner signed in and a drawer open, so it can take cash. */
export async function tillWithOpenShift(s: DepositSeed): Promise<PosCashierContext> {
  // The till refuses a store that is not live (#164).
  await db.update(tenants).set({ status: "active" }).where(eq(tenants.id, s.tenantId));
  const { code } = await createPairingCode(s.tenantId, s.branchId, "counter", s.ownerId);
  const { deviceToken } = await redeemPairingCode(code);
  const device = (await resolveDevice(deviceToken))!;
  const ctx: PosCashierContext = {
    tenantId: s.tenantId, branchId: s.branchId, deviceId: device.deviceId, cashierUserId: s.ownerId,
    cashierName: "Owner", permissions: [], fingerprint: emptyFingerprint(),
  };
  await openShift(ctx, { openingFloat: 200 });
  return ctx;
}

/**
 * Forces a race open instead of hoping for one (the technique of
 * `purchasing/locking.test.ts`): a rival transaction holds the order row
 * `FOR UPDATE`, the callers under test are started one after another and each
 * is left blocked on that row, then the rival commits and they run in the
 * order they queued. Only backends waiting on a lock in this database count.
 */
export async function holdOrderRow(tenantId: string, orderId: string) {
  const rival = await pool.connect();
  await rival.query("BEGIN");
  await rival.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
  await rival.query("SELECT id FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
  let released = false;
  return {
    /** Resolves once `n` backends are blocked on a lock; fails the test if they never are. */
    async waitForBlocked(n: number): Promise<void> {
      for (let i = 0; i < 400; i++) {
        // Statistics views are snapshotted once per transaction: refresh it, or every poll sees the first.
        await rival.query("SELECT pg_stat_clear_snapshot()");
        const { rows } = await rival.query<{ c: number }>(
          "SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()",
        );
        if (rows[0].c >= n) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`expected ${n} backends blocked on the order row`);
    },
    async release(): Promise<void> {
      if (released) return;
      released = true;
      try { await rival.query("COMMIT"); } finally { rival.release(); }
    },
  };
}

export async function orderState(tenantId: string, orderId: string) {
  return withTenant(tenantId, async (tx) => ({
    order: (await tx.select().from(orders).where(eq(orders.id, orderId)))[0],
    tenders: await tx.select().from(orderPayments).where(eq(orderPayments.orderId, orderId)),
    audits: await tx.select().from(auditEvents).where(eq(auditEvents.tenantId, tenantId)),
    alerts: await tx.select().from(notifications),
  }));
}
