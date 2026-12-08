import { and, eq, getTableColumns, gte, lt, asc } from "drizzle-orm";
import { z } from "zod";
import { orders, orderItems, orderStatusEvents, orderStatusEnum, orderChannelEnum, paymentStatusEnum, type OrderStatus } from "@/server/ordering/schema";
import { transitionStatus } from "@/server/ordering/service";
import { customers } from "@/server/customers/schema";
import { deliveryAreas } from "@/server/branches/schema";
import type { Tx } from "@/db/with-tenant";
import type { PublicApiContext, PublicApiHandler, PublicApiResult } from "../handler";
import type { PersonalDataView } from "../pii-reads";
import { notFound } from "../errors";
import { serializeCustomer, serializeDeliveryArea, serializeOrder } from "../serializers";
import { allOf, dateParam, decodeCursor, enumParam, keyset, page, parseLimit, pathId, tsText, uuidParam } from "../params";

const ORDER_PII_FIELDS = ["customerName", "customerPhone", "customerEmail", "deliveryAddressText"];
const CUSTOMER_PII_FIELDS = ["name", "email", "phone", "defaultAddressText"];

/** What a response exposed, for the wrapper's personal-data audit (ids and field names, never values). */
const viewOf = (entityType: "order" | "customer", ids: string[], fields: string[]): PersonalDataView => ({ entityType, ids, fields });

// ── orders ──────────────────────────────────────────────────────────────────

export const listOrdersHandler: PublicApiHandler<Record<string, string>> = async (ctx, { url }) => {
  const limit = parseLimit(url);
  const status = enumParam(url, "status", orderStatusEnum.enumValues);
  const channel = enumParam(url, "channel", orderChannelEnum.enumValues);
  const paymentStatus = enumParam(url, "payment_status", paymentStatusEnum.enumValues);
  const branchId = uuidParam(url, "branch_id");
  const after = dateParam(url, "placed_after");
  const before = dateParam(url, "placed_before");
  const ks = keyset(orders.placedAt, orders.id, decodeCursor(url));
  const rows = await ctx.withTenant((tx) =>
    tx.select({ ...getTableColumns(orders), _ts: tsText(orders.placedAt) }).from(orders)
      .where(allOf(
        eq(orders.tenantId, ctx.tenantId),
        status ? eq(orders.status, status) : undefined,
        channel ? eq(orders.channel, channel) : undefined,
        paymentStatus ? eq(orders.paymentStatus, paymentStatus) : undefined,
        branchId ? eq(orders.branchId, branchId) : undefined,
        after ? gte(orders.placedAt, after) : undefined,
        before ? lt(orders.placedAt, before) : undefined,
        ks.where,
      ))
      .orderBy(...ks.orderBy)
      .limit(limit + 1),
  );
  const result = page(rows, limit, (r) => serializeOrder(r));
  return { body: result, personalData: viewOf("order", result.data.map((o) => o.id), ORDER_PII_FIELDS) };
};

async function orderDetail(tx: Tx, tenantId: string, id: string) {
  const [order] = await tx.select().from(orders).where(and(eq(orders.id, id), eq(orders.tenantId, tenantId))).limit(1);
  if (!order) throw notFound("Order");
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, id));
  const events = await tx.select().from(orderStatusEvents).where(eq(orderStatusEvents.orderId, id)).orderBy(asc(orderStatusEvents.createdAt));
  return serializeOrder(order, items, events);
}

function loadOrderDetail(ctx: PublicApiContext, id: string) {
  return ctx.withTenant((tx) => orderDetail(tx, ctx.tenantId, id));
}

export const getOrderHandler: PublicApiHandler<{ id: string }> = async (ctx, { params }) => {
  const data = await loadOrderDetail(ctx, pathId(params.id, "Order"));
  return { body: { data }, personalData: viewOf("order", [data.id], ORDER_PII_FIELDS) };
};

const statusChange = z.object({
  status: z.enum(orderStatusEnum.enumValues),
  reason: z.string().trim().min(1).max(500).optional(),
}).strict();

/**
 * `orders:write` is THIS and nothing else: the existing state machine with all
 * its side effects (Rx and payment gates, restock on cancel, WhatsApp status
 * message, realtime publish, audit, webhooks). The key is the actor.
 */
export const changeOrderStatusHandler: PublicApiHandler<{ id: string }> = async (ctx, { params, body }) => {
  const id = pathId(params.id, "Order");
  const input = statusChange.parse(body);
  // The response carries PII like any order read, and is recorded as one. It
  // is built (and, with an Idempotency-Key, stored) on the transition's own
  // transaction, so the stored replay is exactly the committed state.
  let result: PublicApiResult | null = null;
  await transitionStatus(ctx.tenantId, id, input.status as OrderStatus, null, input.reason, {
    fingerprint: ctx.audit.fingerprint, actorType: "api_key", apiKeyId: ctx.key.id,
  }, {
    inTx: async (tx) => {
      result = { body: { data: await orderDetail(tx, ctx.tenantId, id) }, personalData: viewOf("order", [id], ORDER_PII_FIELDS) };
      await ctx.completeIdempotentInTx(tx, result);
    },
  });
  return result!;
};

// ── customers ───────────────────────────────────────────────────────────────

export const listCustomersHandler: PublicApiHandler<Record<string, string>> = async (ctx, { url }) => {
  const limit = parseLimit(url);
  const ks = keyset(customers.createdAt, customers.id, decodeCursor(url));
  const rows = await ctx.withTenant((tx) =>
    tx.select({ ...getTableColumns(customers), _ts: tsText(customers.createdAt) }).from(customers)
      .where(allOf(eq(customers.tenantId, ctx.tenantId), ks.where))
      .orderBy(...ks.orderBy)
      .limit(limit + 1),
  );
  const result = page(rows, limit, (r) => serializeCustomer(r));
  return { body: result, personalData: viewOf("customer", result.data.map((c) => c.id), CUSTOMER_PII_FIELDS) };
};

export const getCustomerHandler: PublicApiHandler<{ id: string }> = async (ctx, { params }) => {
  const id = pathId(params.id, "Customer");
  const [row] = await ctx.withTenant((tx) =>
    tx.select().from(customers).where(and(eq(customers.id, id), eq(customers.tenantId, ctx.tenantId))).limit(1),
  );
  if (!row) throw notFound("Customer");
  return { body: { data: serializeCustomer(row) }, personalData: viewOf("customer", [row.id], CUSTOMER_PII_FIELDS) };
};

// ── delivery areas ──────────────────────────────────────────────────────────

/** Small per tenant (a handful per branch), so one unpaginated list. */
export const listDeliveryAreasHandler: PublicApiHandler<Record<string, string>> = async (ctx, { url }) => {
  const branchId = uuidParam(url, "branch_id");
  const rows = await ctx.withTenant((tx) =>
    tx.select().from(deliveryAreas)
      .where(allOf(eq(deliveryAreas.tenantId, ctx.tenantId), branchId ? eq(deliveryAreas.branchId, branchId) : undefined))
      .orderBy(asc(deliveryAreas.branchId), asc(deliveryAreas.sortOrder), asc(deliveryAreas.id)),
  );
  return { body: { data: rows.map(serializeDeliveryArea), next_cursor: null } };
};

