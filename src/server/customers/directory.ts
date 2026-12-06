import { and, count, desc, eq, isNull, max, sql, type SQL } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { phoneKey } from "@/lib/phone";
import { isUuid } from "@/lib/uuid";
import { orders } from "@/server/ordering/schema";
import { customers, type Customer } from "./schema";

/**
 * The merchant's view of everyone who has bought from the store (R7):
 * registered customers, and "guests" — people who ordered without an account,
 * recognised by their phone number.
 *
 * A guest is not a row anywhere. It is every order with no `customerId` that
 * shares one normalised phone number (`customer_phone_key`, migration 0059),
 * shown under the name used on the most recent of them. Anonymous till sales
 * carry a placeholder number that normalises to nothing and are not guests.
 *
 * A guest is addressed by the id of one of their orders, never by the phone
 * number — a number in a URL ends up in browser history and access logs.
 *
 * Registered customers and guests are kept apart even when they share a
 * number: an account's phone is whatever its owner typed, so folding a
 * guest's orders into it would attribute purchases on an unproven claim. The
 * two detail views point at each other instead.
 *
 * Read-only. `orders.customer_email` is deliberately not read here: that
 * column's contract (see the orders schema) limits it to delivering a buyer's
 * own tax document, so a guest has no email in this directory and email search
 * covers account addresses only.
 */

/** Orders that count toward what a customer has spent. */
const COUNTS_AS_SPEND = sql`${orders.status} NOT IN ('cancelled', 'rejected')`;

export const DIRECTORY_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
/** How many of a customer's most recent orders the detail view lists; totals cover all of them. */
export const DETAIL_ORDER_LIMIT = 100;

export type DirectoryEntry = {
  kind: "registered" | "guest";
  /** A registered customer's id, or the id of a guest's most recent order. */
  ref: string;
  name: string;
  phone: string | null;
  email: string | null;
  status: Customer["status"] | null;
  orderCount: number;
  /** Total of their orders that were not cancelled or rejected. Refunds are not deducted. */
  orderValue: string;
  lastOrderAt: Date | null;
  /** Account creation for a registered customer; first order for a guest. */
  firstSeenAt: Date;
  emailVerified: boolean;
  phoneVerified: boolean;
  tradeApproved: boolean;
  tradeDiscountPercent: string | null;
};

export type DirectoryPage = {
  entries: DirectoryEntry[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
};

type DirectoryRow = {
  kind: "registered" | "guest"; ref: string; name: string; phone: string | null; email: string | null;
  status: Customer["status"] | null; order_count: string; order_value: string;
  last_order_at: Date | string | null; first_seen_at: Date | string;
  email_verified: boolean; phone_verified: boolean; trade_approved: boolean; trade_discount_percent: string | null;
};

const asDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));

/** Makes typed text match literally inside a LIKE pattern. */
const likeLiteral = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Everyone, one row each: registered customers and guest groups, in one shape. */
function everyone(tenantId: string): SQL {
  return sql`
    SELECT 'registered' AS kind, c.id::text AS ref, c.name, c.phone, c.email, c.status::text AS status,
           c.name AS search_names, customer_phone_key(c.phone) AS phone_key,
           coalesce(o.order_count, 0) AS order_count, coalesce(o.order_value, 0) AS order_value,
           o.last_order_at, c.created_at AS first_seen_at,
           c.email_verified_at IS NOT NULL AS email_verified, c.phone_verified_at IS NOT NULL AS phone_verified,
           c.trade_approved, c.trade_discount_percent::text AS trade_discount_percent
    FROM customers c
    LEFT JOIN (
      SELECT customer_id, count(*) AS order_count,
             sum(total) FILTER (WHERE ${COUNTS_AS_SPEND}) AS order_value,
             max(placed_at) AS last_order_at
      FROM orders
      WHERE tenant_id = ${tenantId} AND customer_id IS NOT NULL
      GROUP BY customer_id
    ) o ON o.customer_id = c.id
    WHERE c.tenant_id = ${tenantId}
    UNION ALL
    SELECT 'guest' AS kind,
           (array_agg(id ORDER BY placed_at DESC, id))[1]::text AS ref,
           (array_agg(customer_name ORDER BY placed_at DESC, id))[1] AS name,
           (array_agg(customer_phone ORDER BY placed_at DESC, id))[1] AS phone,
           NULL AS email, NULL AS status,
           string_agg(DISTINCT customer_name, ' ') AS search_names,
           customer_phone_key(customer_phone) AS phone_key,
           count(*) AS order_count,
           coalesce(sum(total) FILTER (WHERE ${COUNTS_AS_SPEND}), 0) AS order_value,
           max(placed_at) AS last_order_at, min(placed_at) AS first_seen_at,
           false AS email_verified, false AS phone_verified, false AS trade_approved, NULL AS trade_discount_percent
    FROM orders
    WHERE tenant_id = ${tenantId} AND customer_id IS NULL AND customer_phone_key(customer_phone) <> ''
    GROUP BY customer_phone_key(customer_phone)`;
}

/** The WHERE clause for a search box value, or nothing for a blank one. */
function matching(search: string): SQL {
  const text = search.trim();
  if (!text) return sql``;
  const pattern = `%${likeLiteral(text)}%`;
  // A phone search is whatever digits were typed, reduced the way stored
  // numbers are — so "+20 101…", "0101…" and a middle fragment all find it.
  const digits = phoneKey(text);
  const byPhone = digits.length >= 3 ? sql` OR phone_key LIKE ${`%${digits}%`}` : sql``;
  return sql`WHERE (search_names ILIKE ${pattern} OR email ILIKE ${pattern}${byPhone})`;
}

/**
 * One page of the directory, most recently active first. Search matches a name
 * (for a guest, any name they ordered under), an account's email, or a phone
 * number in any spelling.
 */
export async function listCustomerDirectory(
  tenantId: string,
  opts: { search?: string; page?: number; pageSize?: number } = {},
): Promise<DirectoryPage> {
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(opts.pageSize ?? DIRECTORY_PAGE_SIZE) || DIRECTORY_PAGE_SIZE));
  const page = Math.max(1, Math.trunc(opts.page ?? 1) || 1);
  const where = matching(opts.search ?? "");

  return withTenant(tenantId, async (tx) => {
    const base = everyone(tenantId);
    const { rows: [tally] } = await tx.execute<{ n: string }>(sql`SELECT count(*) AS n FROM (${base}) everyone ${where}`);
    const total = Number(tally?.n ?? 0);
    const { rows } = await tx.execute<DirectoryRow>(sql`
      SELECT kind, ref, name, phone, email, status, order_count, round(order_value, 2)::text AS order_value,
             last_order_at, first_seen_at, email_verified, phone_verified, trade_approved, trade_discount_percent
      FROM (${base}) everyone ${where}
      ORDER BY coalesce(last_order_at, first_seen_at) DESC, ref
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`);

    return {
      entries: rows.map((r) => ({
        kind: r.kind, ref: r.ref, name: r.name, phone: r.phone, email: r.email, status: r.status,
        orderCount: Number(r.order_count), orderValue: r.order_value,
        lastOrderAt: r.last_order_at ? asDate(r.last_order_at) : null, firstSeenAt: asDate(r.first_seen_at),
        emailVerified: r.email_verified, phoneVerified: r.phone_verified,
        tradeApproved: r.trade_approved, tradeDiscountPercent: r.trade_discount_percent,
      })),
      total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)),
    };
  });
}

const orderSummary = {
  id: orders.id,
  orderNumber: orders.orderNumber,
  status: orders.status,
  paymentStatus: orders.paymentStatus,
  channel: orders.channel,
  fulfillmentType: orders.fulfillmentType,
  total: orders.total,
  placedAt: orders.placedAt,
  customerName: orders.customerName,
  customerPhone: orders.customerPhone,
};

export type CustomerOrderSummary = {
  id: string; orderNumber: number; status: typeof orders.$inferSelect.status;
  paymentStatus: typeof orders.$inferSelect.paymentStatus; channel: typeof orders.$inferSelect.channel;
  fulfillmentType: typeof orders.$inferSelect.fulfillmentType; total: string; placedAt: Date;
  customerName: string; customerPhone: string;
};

export type CustomerTotals = { orderCount: number; orderValue: string; lastOrderAt: Date | null };

async function totalsFor(tx: Tx, scope: SQL | undefined): Promise<CustomerTotals> {
  const [row] = await tx.select({
    orderCount: count(),
    orderValue: sql<string>`round(coalesce(sum(${orders.total}) FILTER (WHERE ${COUNTS_AS_SPEND}), 0), 2)::text`,
    lastOrderAt: max(orders.placedAt),
  }).from(orders).where(scope);
  return { orderCount: Number(row?.orderCount ?? 0), orderValue: row?.orderValue ?? "0.00", lastOrderAt: row?.lastOrderAt ?? null };
}

/** The scope of one guest: this store's account-less orders under one normalised number. */
const guestOrders = (tenantId: string, key: string) => and(
  eq(orders.tenantId, tenantId), isNull(orders.customerId),
  sql`customer_phone_key(${orders.customerPhone}) = ${key}`,
);

/** A registered customer as staff may see them — the row without its credential. */
export type CustomerProfile = Omit<Customer, "passwordHash">;

export type RegisteredCustomerDetail = {
  customer: CustomerProfile;
  /** Most recent first, capped at DETAIL_ORDER_LIMIT; `totals` covers all of them. */
  orders: CustomerOrderSummary[];
  totals: CustomerTotals;
  /** Orders placed WITHOUT signing in under the same phone number: how many, and a handle to open them. */
  guestOrders: { count: number; ref: string | null };
};

export async function getRegisteredCustomerDetail(tenantId: string, customerId: string): Promise<RegisteredCustomerDetail | null> {
  if (!isUuid(customerId)) return null;
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.select().from(customers)
      .where(and(eq(customers.id, customerId), eq(customers.tenantId, tenantId))).limit(1);
    if (!row) return null;
    const { passwordHash: _credential, ...customer } = row;
    void _credential;

    const mine = and(eq(orders.tenantId, tenantId), eq(orders.customerId, customerId));
    const list = await tx.select(orderSummary).from(orders).where(mine)
      .orderBy(desc(orders.placedAt), desc(orders.orderNumber)).limit(DETAIL_ORDER_LIMIT);

    const key = phoneKey(customer.phone);
    let asGuest: RegisteredCustomerDetail["guestOrders"] = { count: 0, ref: null };
    if (key) {
      const scope = guestOrders(tenantId, key);
      const [latest] = await tx.select({ id: orders.id }).from(orders).where(scope).orderBy(desc(orders.placedAt), orders.id).limit(1);
      if (latest) asGuest = { count: (await totalsFor(tx, scope)).orderCount, ref: latest.id };
    }
    return { customer, orders: list, totals: await totalsFor(tx, mine), guestOrders: asGuest };
  });
}

export type GuestCustomerDetail = {
  /** The name and number as given on their most recent order. */
  guest: { name: string; phone: string; firstSeenAt: Date };
  orders: CustomerOrderSummary[];
  totals: CustomerTotals;
  /** A registered account holding the same phone number, if there is one. */
  account: { id: string; name: string } | null;
};

/** A guest's history, opened from ANY one of their orders. */
export async function getGuestCustomerDetail(tenantId: string, orderId: string): Promise<GuestCustomerDetail | null> {
  if (!isUuid(orderId)) return null;
  return withTenant(tenantId, async (tx) => {
    const [seed] = await tx.select({ phone: orders.customerPhone }).from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId), isNull(orders.customerId))).limit(1);
    const key = phoneKey(seed?.phone);
    if (!key) return null;

    const scope = guestOrders(tenantId, key);
    const list = await tx.select(orderSummary).from(orders).where(scope)
      .orderBy(desc(orders.placedAt), orders.id).limit(DETAIL_ORDER_LIMIT);
    if (list.length === 0) return null;
    const [oldest] = await tx.select({ placedAt: orders.placedAt }).from(orders).where(scope).orderBy(orders.placedAt).limit(1);

    const [account] = await tx.select({ id: customers.id, name: customers.name }).from(customers)
      .where(and(eq(customers.tenantId, tenantId), sql`customer_phone_key(${customers.phone}) = ${key}`))
      .orderBy(customers.createdAt).limit(1);

    return {
      guest: { name: list[0].customerName, phone: list[0].customerPhone, firstSeenAt: oldest?.placedAt ?? list[0].placedAt },
      orders: list,
      totals: await totalsFor(tx, scope),
      account: account ?? null,
    };
  });
}
