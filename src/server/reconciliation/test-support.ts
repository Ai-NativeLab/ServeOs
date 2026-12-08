import { randomUUID } from "node:crypto";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { users } from "@/server/auth/schema";
import { orders, type OrderStatus } from "@/server/ordering/schema";
import { posDevices } from "@/server/pos/schema";
import { orderPayments, type OrderPayment } from "@/server/pos/tender-schema";
import { posShifts, cashCounts, cashMovements, type CashMovementType } from "@/server/pos/shift-schema";
import { refunds, refundPayments } from "@/server/pos/refund-schema";

/**
 * Fixtures for reconciliation tests. Reconciliation only READS operational
 * rows, so its tests write those rows directly — exact amounts and exact
 * timestamps — rather than driving the till and the gateway to produce them.
 * Every amount here is a 2-dp string, exactly as `money()` stores it.
 */

let n = 0;

export type ReconSeed = { tenantId: string; branchId: string; userId: string; deviceId: string; timeZone: string };

export async function seedReconTenant(opts: { timeZone?: string; slug?: string } = {}): Promise<ReconSeed> {
  const i = ++n;
  const timeZone = opts.timeZone ?? "Africa/Cairo";
  const [t] = await db.insert(tenants).values({
    slug: opts.slug ?? `recon-${i}-${randomUUID().slice(0, 6)}`, name: "Recon", country: "EG", timezone: timeZone, status: "active",
  }).returning();
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `recon-${i}@x.com`, passwordHash: "x" }).returning();
  const { branchId, deviceId } = await withTenant(t.id, async (tx) => {
    const [b] = await tx.insert(branches).values({ tenantId: t.id, name: "Main" }).returning();
    const [d] = await tx.insert(posDevices).values({ tenantId: t.id, branchId: b.id, token: `tok-${randomUUID()}`, label: "Till 1", createdByUserId: u.id }).returning();
    return { branchId: b.id, deviceId: d.id };
  });
  return { tenantId: t.id, branchId, userId: u.id, deviceId, timeZone };
}

/** An instant given as Cairo wall-clock time (UTC+2 in winter, no DST in December). */
export function cairo(local: string): Date {
  return new Date(`${local}+02:00`);
}

let orderNumber = 0;

export async function seedOrder(s: ReconSeed, o: {
  total: string;
  channel?: "web" | "pos" | "whatsapp";
  status?: OrderStatus;
  paymentStatus?: "unpaid" | "pending_verification" | "partially_paid" | "paid" | "refunded" | "partially_refunded";
  paymentMethod?: "cash" | "instapay" | "vodafone_cash" | "mobile_wallet" | "bank" | "card" | "wallet";
  depositAmount?: string | null;
  placedAt: Date;
}) {
  return withTenant(s.tenantId, async (tx) => {
    const [row] = await tx.insert(orders).values({
      tenantId: s.tenantId, branchId: s.branchId, orderNumber: ++orderNumber,
      fulfillmentType: "pickup", channel: o.channel ?? "pos",
      status: o.status ?? "completed", paymentStatus: o.paymentStatus ?? "paid", paymentMethod: o.paymentMethod ?? "cash",
      customerName: "C", customerPhone: "01000000000",
      subtotal: o.total, vatRateSnapshot: "0", vatAmount: "0.00", total: o.total,
      depositAmount: o.depositAmount ?? null,
      statusToken: `recon-${randomUUID()}`, placedAt: o.placedAt, updatedAt: o.placedAt,
    }).returning();
    return row;
  });
}

export async function seedPayment(s: ReconSeed, p: {
  orderId: string;
  amount: string;
  method?: OrderPayment["method"];
  tendered?: string | null;
  change?: string | null;
  shiftId?: string | null;
  clientPaymentId?: string;
  gatewayProvider?: string | null;
  processorTxnId?: string | null;
  collectedVia?: OrderPayment["collectedVia"];
  createdAt: Date;
}) {
  return withTenant(s.tenantId, async (tx) => {
    const [row] = await tx.insert(orderPayments).values({
      tenantId: s.tenantId, orderId: p.orderId, method: p.method ?? "cash", amount: p.amount,
      tenderedAmount: p.tendered ?? null, changeAmount: p.change ?? null,
      takenByUserId: p.gatewayProvider ? null : s.userId, shiftId: p.shiftId ?? null,
      clientPaymentId: p.clientPaymentId ?? randomUUID(),
      gatewayProvider: p.gatewayProvider ?? null, processorTxnId: p.processorTxnId ?? null,
      status: p.gatewayProvider ? "captured" : null, collectedVia: p.collectedVia ?? null, createdAt: p.createdAt,
    }).returning();
    return row;
  });
}

export async function seedRefund(s: ReconSeed, r: {
  orderId: string;
  total: string;
  shiftId?: string | null;
  createdAt: Date;
  payments: { method: "cash" | "card" | "store_credit" | "other" | "wallet"; amount: string; gatewayProvider?: string; processorTxnId?: string }[];
}) {
  return withTenant(s.tenantId, async (tx) => {
    const [refund] = await tx.insert(refunds).values({
      tenantId: s.tenantId, orderId: r.orderId, branchId: s.branchId, kind: "partial", reasonCode: "other",
      totalAmount: r.total, byUserId: s.userId, shiftId: r.shiftId ?? null, clientRefundId: randomUUID(), createdAt: r.createdAt,
    }).returning();
    const pays = await tx.insert(refundPayments).values(r.payments.map((p) => ({
      tenantId: s.tenantId, refundId: refund.id, method: p.method, amount: p.amount, takenByUserId: s.userId,
      gatewayProvider: p.gatewayProvider ?? null, processorTxnId: p.processorTxnId ?? null, createdAt: r.createdAt,
    }))).returning();
    return { refund, payments: pays };
  });
}

export async function seedShift(s: ReconSeed, sh: {
  openingFloat: string;
  openedAt: Date;
  closedAt?: Date | null;
  counted?: string;
  posExpected?: string;
  movements?: { type: CashMovementType; amount: string; at: Date }[];
}) {
  return withTenant(s.tenantId, async (tx) => {
    const [shift] = await tx.insert(posShifts).values({
      tenantId: s.tenantId, branchId: s.branchId, deviceId: s.deviceId, openedByUserId: s.userId,
      closedByUserId: sh.closedAt ? s.userId : null, status: sh.closedAt ? "closed" : "open",
      openingFloat: sh.openingFloat, openedAt: sh.openedAt, closedAt: sh.closedAt ?? null,
    }).returning();
    await tx.insert(cashCounts).values({
      tenantId: s.tenantId, shiftId: shift.id, kind: "opening", countedTotal: sh.openingFloat,
      expectedTotal: sh.openingFloat, variance: "0.00", byUserId: s.userId, createdAt: sh.openedAt,
    });
    for (const m of sh.movements ?? []) {
      await tx.insert(cashMovements).values({
        tenantId: s.tenantId, shiftId: shift.id, type: m.type, amount: m.amount, reasonCode: "other", byUserId: s.userId, createdAt: m.at,
      });
    }
    if (sh.closedAt && sh.counted !== undefined) {
      const expected = sh.posExpected ?? sh.counted;
      await tx.insert(cashCounts).values({
        tenantId: s.tenantId, shiftId: shift.id, kind: "closing", countedTotal: sh.counted,
        expectedTotal: expected, variance: (Number(sh.counted) - Number(expected)).toFixed(2), byUserId: s.userId, createdAt: sh.closedAt,
      });
    }
    return shift;
  });
}
