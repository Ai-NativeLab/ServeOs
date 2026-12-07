import { and, count, desc, eq, isNull, max, sql, type SQL } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { phoneKey, phoneSearchFragments } from "@/lib/phone";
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

/** Orders that count toward what a customer has spent: not cancelled, rejected or returned by a courier (S6). */
const COUNTS_AS_SPEND = sql`${orders.status} NOT IN ('cancelled', 'rejected', 'returned')`;

export const DIRECTORY_PAGE_SIZE = 25;
/** Orders per page on a customer's detail view; the totals cover every order. */
export const DETAIL_ORDER_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
/** No store has this many pages; a larger number is a typo or a probe, and is answered as this one. */
const MAX_PAGE = 100_000;

/** A whole number within bounds, whatever was asked for — NaN, a fraction, 1e308, Infinity. */
function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || Number.isNaN(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export type Paging = { page?: number; pageSize?: number };

/**
 * What is known about a customer's phone number. Two different facts, never
 * collapsed into one flag: `verified` is proof of the handset (a code sent to
 * the number); `confirmed_by_account_holder` is only the account holder's own
 * word, given with a code sent to their email.
 */
export type PhoneCheck = "verified" | "confirmed_by_account_holder" | "none";

export type DirectoryEntry = {
  kind: "registered" | "guest";
  /** A registered customer's id, or the id of a guest's most recent order. */
  ref: string;
  name: string;
  phone: string | null;
  email: string | null;
  status: Customer["status"] | null;
  orderCount: number;
  /** Total of their orders that were not cancelled, rejected or returned. Refunds are not deducted. */
  orderValue: string;
  lastOrderAt: Date | null;
  /** Account creation for a registered customer; first order for a guest. */
  firstSeenAt: Date;
  emailVerified: boolean;
  phoneCheck: PhoneCheck;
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
  email_verified: boolean; phone_check: PhoneCheck; trade_approved: boolean; trade_discount_percent: string | null;
  total: string;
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
           c.email_verified_at IS NOT NULL AS email_verified,
           CASE WHEN c.phone_verified_at IS NOT NULL THEN 'verified'
                WHEN c.phone_confirmed_at IS NOT NULL THEN 'confirmed_by_account_holder'
                ELSE 'none' END AS phone_check,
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
           false AS email_verified, 'none' AS phone_check, false AS trade_approved, NULL AS trade_discount_percent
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
  // numbers are — see phoneSearchFragments for the spellings it understands.
  const byPhone = phoneSearchFragments(text).map((digits) => sql` OR phone_key LIKE ${`%${digits}%`}`);
  return sql`WHERE (search_names ILIKE ${pattern} OR email ILIKE ${pattern}${sql.join(byPhone, sql``)})`;
}

/**
 * One page of the directory, most recently active first. Search matches a name
 * (for a guest, any name they ordered under), an account's email, or a phone
 * number in any spelling.
 *
 * ONE statement: the store's orders are aggregated once, and both the page and
 * the full count are read off that one result. The count comes back even when
 * the page is past the end, which is what the LEFT JOIN is for.
 */
export async function listCustomerDirectory(
  tenantId: string,
  opts: Paging & { search?: string } = {},
): Promise<DirectoryPage> {
  const pageSize = clampInt(opts.pageSize, 1, MAX_PAGE_SIZE, DIRECTORY_PAGE_SIZE);
  const page = clampInt(opts.page, 1, MAX_PAGE, 1);

  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<DirectoryRow>(sql`
      WITH everyone AS MATERIALIZED (${everyone(tenantId)}),
      matched AS MATERIALIZED (SELECT * FROM everyone ${matching(opts.search ?? "")}),
      shown AS (
        SELECT * FROM matched
        ORDER BY coalesce(last_order_at, first_seen_at) DESC, ref
        LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
      )
      SELECT tally.total, shown.kind, shown.ref, shown.name, shown.phone, shown.email, shown.status, shown.order_count,
             round(shown.order_value, 2)::text AS order_value, shown.last_order_at, shown.first_seen_at,
             shown.email_verified, shown.phone_check, shown.trade_approved, shown.trade_discount_percent
      FROM (SELECT count(*) AS total FROM matched) tally
      LEFT JOIN shown ON true
      ORDER BY coalesce(shown.last_order_at, shown.first_seen_at) DESC, shown.ref`);

    const total = Number(rows[0]?.total ?? 0);
    return {
      // A page past the end is the count row alone, with no customer on it.
      entries: rows.filter((r) => r.ref !== null).map((r) => ({
        kind: r.kind, ref: r.ref, name: r.name, phone: r.phone, email: r.email, status: r.status,
        orderCount: Number(r.order_count), orderValue: r.order_value,
        lastOrderAt: r.last_order_at ? asDate(r.last_order_at) : null, firstSeenAt: asDate(r.first_seen_at),
        emailVerified: r.email_verified, phoneCheck: r.phone_check,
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
export type OrderPage = { page: number; pageSize: number; pageCount: number };

/** Which slice of a customer's orders to list, and how to describe it once the count is known. */
function orderPaging(paging: Paging) {
  const pageSize = clampInt(paging.pageSize, 1, MAX_PAGE_SIZE, DETAIL_ORDER_PAGE_SIZE);
  const page = clampInt(paging.page, 1, MAX_PAGE, 1);
  return {
    limit: pageSize, offset: (page - 1) * pageSize,
    describe: (orderCount: number): OrderPage => ({ page, pageSize, pageCount: Math.max(1, Math.ceil(orderCount / pageSize)) }),
  };
}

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
  /** One page, most recent first; `totals` covers every order. */
  orders: CustomerOrderSummary[];
  orderPage: OrderPage;
  totals: CustomerTotals;
  phoneCheck: PhoneCheck;
  /** Orders placed WITHOUT signing in under the same phone number: how many, and a handle to open them. */
  guestOrders: { count: number; ref: string | null };
};

export async function getRegisteredCustomerDetail(
  tenantId: string, customerId: string, paging: Paging = {},
): Promise<RegisteredCustomerDetail | null> {
  if (!isUuid(customerId)) return null;
  const slice = orderPaging(paging);
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.select().from(customers)
      .where(and(eq(customers.id, customerId), eq(customers.tenantId, tenantId))).limit(1);
    if (!row) return null;
    const { passwordHash: _credential, ...customer } = row;
    void _credential;

    const mine = and(eq(orders.tenantId, tenantId), eq(orders.customerId, customerId));
    const list = await tx.select(orderSummary).from(orders).where(mine)
      .orderBy(desc(orders.placedAt), desc(orders.orderNumber)).limit(slice.limit).offset(slice.offset);

    const key = phoneKey(customer.phone);
    let asGuest: RegisteredCustomerDetail["guestOrders"] = { count: 0, ref: null };
    if (key) {
      const scope = guestOrders(tenantId, key);
      const [latest] = await tx.select({ id: orders.id }).from(orders).where(scope).orderBy(desc(orders.placedAt), orders.id).limit(1);
      if (latest) asGuest = { count: (await totalsFor(tx, scope)).orderCount, ref: latest.id };
    }
    const totals = await totalsFor(tx, mine);
    const phoneCheck: PhoneCheck = customer.phoneVerifiedAt ? "verified"
      : customer.phoneConfirmedAt ? "confirmed_by_account_holder" : "none";
    return { customer, orders: list, orderPage: slice.describe(totals.orderCount), totals, phoneCheck, guestOrders: asGuest };
  });
}

export type GuestCustomerDetail = {
  /** The name and number as given on their most recent order. */
  guest: { name: string; phone: string; firstSeenAt: Date };
  /** One page, most recent first; `totals` covers every order. */
  orders: CustomerOrderSummary[];
  orderPage: OrderPage;
  totals: CustomerTotals;
  /** A registered account holding the same phone number, if there is one. */
  account: { id: string; name: string } | null;
};

/** A guest's history, opened from ANY one of their orders. */
export async function getGuestCustomerDetail(
  tenantId: string, orderId: string, paging: Paging = {},
): Promise<GuestCustomerDetail | null> {
  if (!isUuid(orderId)) return null;
  const slice = orderPaging(paging);
  return withTenant(tenantId, async (tx) => {
    const [seed] = await tx.select({ phone: orders.customerPhone }).from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId), isNull(orders.customerId))).limit(1);
    const key = phoneKey(seed?.phone);
    if (!key) return null;

    const scope = guestOrders(tenantId, key);
    const newestFirst = [desc(orders.placedAt), orders.id] as const;
    // Who they are comes from their most recent order, whichever page is shown.
    const [latest] = await tx.select(orderSummary).from(orders).where(scope).orderBy(...newestFirst).limit(1);
    if (!latest) return null;
    const list = await tx.select(orderSummary).from(orders).where(scope)
      .orderBy(...newestFirst).limit(slice.limit).offset(slice.offset);
    const [oldest] = await tx.select({ placedAt: orders.placedAt }).from(orders).where(scope).orderBy(orders.placedAt).limit(1);

    const [account] = await tx.select({ id: customers.id, name: customers.name }).from(customers)
      .where(and(eq(customers.tenantId, tenantId), sql`customer_phone_key(${customers.phone}) = ${key}`))
      .orderBy(customers.createdAt).limit(1);

    const totals = await totalsFor(tx, scope);
    return {
      guest: { name: latest.customerName, phone: latest.customerPhone, firstSeenAt: oldest?.placedAt ?? latest.placedAt },
      orders: list,
      orderPage: slice.describe(totals.orderCount),
      totals,
      account: account ?? null,
    };
  });
}
