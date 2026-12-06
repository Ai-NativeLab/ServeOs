import { eq, and, or, ilike, desc, sql , gte , lte, gt } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { onboardingApplications } from "@/server/onboarding/schema";
import { auditLogs } from "./audit.schema";
import {
  subscriptions,
  plans,
  type Plan,
  type Subscription,
} from "@/server/subscription/schema";
import { getPlanForTenant } from "@/server/subscription/service";
import { branches } from "@/server/branches/schema";
import { products } from "@/server/catalog/schema";
import { orders } from "@/server/ordering/schema";
import { invoices } from "@/server/billing/schema";
import { applyPaidInvoice } from "@/server/billing/service";

export async function listPendingApplications() {
  return db
    .select({
      applicationId: onboardingApplications.id,
      tenantId: tenants.id,
      tenantName: tenants.name,
      slug: tenants.slug,
      submittedAt: onboardingApplications.submittedAt,
      vertical: tenants.vertical,
    })
    .from(onboardingApplications)
    .innerJoin(tenants, eq(tenants.id, onboardingApplications.tenantId))
    .where(eq(onboardingApplications.status, "pending"));
}

export async function approveTenant(
  tenantId: string,
  adminUserId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [t] = await tx
      .update(tenants)
      .set({ status: "active" })
      .where(eq(tenants.id, tenantId))
      .returning();
    if (!t) throw new Error("Tenant not found");
    await tx
      .update(onboardingApplications)
      .set({ status: "approved", reviewedBy: adminUserId })
      .where(eq(onboardingApplications.tenantId, tenantId));
    await tx.insert(auditLogs).values({
      tenantId,
      actorUserId: adminUserId,
      action: "tenant.approved",
      target: tenantId,
    });
  });
}

export async function rejectTenant(
  tenantId: string,
  adminUserId: string,
  notes: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [t] = await tx
      .update(tenants)
      .set({ status: "rejected" })
      .where(eq(tenants.id, tenantId))
      .returning();
    if (!t) throw new Error("Tenant not found");
    await tx
      .update(onboardingApplications)
      .set({ status: "rejected", reviewedBy: adminUserId, reviewNotes: notes })
      .where(eq(onboardingApplications.tenantId, tenantId));
    await tx.insert(auditLogs).values({
      tenantId,
      actorUserId: adminUserId,
      action: "tenant.rejected",
      target: tenantId,
      metadata: { notes },
    });
  });
}

export async function suspendTenant(
  tenantId: string,
  adminUserId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [t] = await tx
      .update(tenants)
      .set({ status: "suspended" })
      .where(eq(tenants.id, tenantId))
      .returning();
    if (!t) throw new Error("Tenant not found");
    await tx.insert(auditLogs).values({
      tenantId,
      actorUserId: adminUserId,
      action: "tenant.suspended",
      target: tenantId,
    });
  });
}

export type TenantRow = {
  id: string;
  slug: string;
  name: string;
  status: string;
  vertical: string;
  country: string;
  currency: string;
  createdAt: Date;
  planKey: string | null;
  planName: string | null;
  subscriptionStatus: string | null;
};

export type ListTenantsResult = { rows: TenantRow[]; total: number };

export async function listTenants(
  opts: {
    status?: string;
    search?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<ListTenantsResult> {
  const conditions = [];
  if (opts.status) conditions.push(sql`${tenants.status} = ${opts.status}`);
  if (opts.search)
    conditions.push(
      or(
        ilike(tenants.name, `%${opts.search}%`),
        ilike(tenants.slug, `%${opts.search}%`),
      ),
    );
  const where = conditions.length ? and(...conditions) : undefined;

  const [countRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(tenants)
    .where(where);

  const rows = await db
    .select({
      id: tenants.id,
      slug: tenants.slug,
      name: tenants.name,
      status: tenants.status,
      vertical: tenants.vertical,
      country: tenants.country,
      currency: tenants.currency,
      createdAt: tenants.createdAt,
      planKey: plans.key,
      planName: plans.name,
      subscriptionStatus: subscriptions.status,
    })
    .from(tenants)
    .leftJoin(subscriptions, eq(subscriptions.tenantId, tenants.id))
    .leftJoin(plans, eq(plans.id, subscriptions.planId))
    .where(where)
    .orderBy(desc(tenants.createdAt))
    .limit(opts.limit ?? 25)
    .offset(opts.offset ?? 0);
  return { rows, total: countRow?.count ?? 0 };
}

export type TenantDetail = {
  tenant: typeof tenants.$inferSelect;
  subscription: Subscription | null;
  plan: Plan | null;
  branchCount: number;
  productCount: number;
  publishedProductCount: number;
  orderCount: number;
};

export async function getTenantDetail(
  tenantId: string,
): Promise<TenantDetail | null> {
  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  if (!tenant) return null;
  const [sub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.tenantId, tenantId))
    .limit(1);
  const plan = sub ? await getPlanForTenant(tenantId) : null;
  const [b] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(branches)
    .where(eq(branches.tenantId, tenantId));
  const [p] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(products)
    .where(eq(products.tenantId, tenantId));
  const [pp] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(products)
    .where(
      and(eq(products.tenantId, tenantId), eq(products.isPublished, true)),
    );
  const [o] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(orders)
    .where(eq(orders.tenantId, tenantId));
  return {
    tenant,
    subscription: sub ?? null,
    plan,
    branchCount: b?.count ?? 0,
    productCount: p?.count ?? 0,
    publishedProductCount: pp?.count ?? 0,
    orderCount: o?.count ?? 0,
  };
}

export type AuditRow = {
  id: string;
  action: string;
  target: string | null;
  tenantId: string | null;
  tenantName: string | null;
  actorUserId: string | null;
  createdAt: Date;
  metadata: Record<string, unknown>;
};

export type ListAuditLogsResult = { rows: AuditRow[]; total: number };

export async function listAuditLogs(
  opts: {
    action?: string;
    tenantId?: string;
    from?: Date;
    to?: Date;
    limit?: number;
    offset?: number;
  } = {},
): Promise<ListAuditLogsResult> {
  const conditions = [];
  if (opts.action) conditions.push(eq(auditLogs.action, opts.action));
  if (opts.tenantId) conditions.push(eq(auditLogs.tenantId, opts.tenantId));
  if (opts.from) conditions.push(gte(auditLogs.createdAt, opts.from));
  if (opts.to) conditions.push(lte(auditLogs.createdAt, opts.to));
  const where = conditions.length ? and(...conditions) : undefined;

  const [countRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(auditLogs)
    .where(where);

  const rows = await db
    .select({
      id: auditLogs.id,
      action: auditLogs.action,
      target: auditLogs.target,
      tenantId: auditLogs.tenantId,
      tenantName: tenants.name,
      actorUserId: auditLogs.actorUserId,
      createdAt: auditLogs.createdAt,
      metadata: auditLogs.metadata,
    })
    .from(auditLogs)
    .leftJoin(tenants, eq(tenants.id, auditLogs.tenantId))
    .where(where)
    .orderBy(desc(auditLogs.createdAt))
    .limit(opts.limit ?? 25)
    .offset(opts.offset ?? 0);

  return { rows, total: countRow?.count ?? 0 };
}

export async function listDistinctAuditActions(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ action: auditLogs.action })
    .from(auditLogs);
  return rows.map((r) => r.action).sort();
}

export type TenantOption = { id: string; name: string; slug: string };

export async function listTenantOptions(): Promise<TenantOption[]> {
  return db
    .select({ id: tenants.id, name: tenants.name, slug: tenants.slug })
    .from(tenants)
    .orderBy(tenants.name);
}

async function setSubscriptionStatus(
  tenantId: string,
  status: Subscription["status"],
  adminUserId: string,
  action: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [sub] = await tx
      .update(subscriptions)
      .set({ status })
      .where(eq(subscriptions.tenantId, tenantId))
      .returning();
    if (!sub) throw new Error("Subscription not found");
    await tx
      .insert(auditLogs)
      .values({ tenantId, actorUserId: adminUserId, action, target: sub.id });
  });
}

export async function activateTenant(
  tenantId: string,
  adminUserId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [t] = await tx
      .update(tenants)
      .set({ status: "active" })
      .where(eq(tenants.id, tenantId))
      .returning();
    if (!t) throw new Error("Tenant not found");
    await tx.insert(auditLogs).values({
      tenantId,
      actorUserId: adminUserId,
      action: "tenant.activated",
      target: tenantId,
    });
  });
}

export async function cancelSubscription(
  tenantId: string,
  adminUserId: string,
): Promise<void> {
  await setSubscriptionStatus(
    tenantId,
    "canceled",
    adminUserId,
    "tenant.subscription.canceled",
  );  // The paid period ends with the cancellation: close it on the invoice, which
  // is the history platform MRR is read from.
  const now = new Date();
  await db
    .update(invoices)
    .set({ periodEnd: now })
    .where(
      and(
        eq(invoices.tenantId, tenantId),
        eq(invoices.status, "paid"),
        gt(invoices.periodEnd, now),
      ),
    );
}

export async function forceSubscriptionActive(
  tenantId: string,
  adminUserId: string,
): Promise<void> {
  await setSubscriptionStatus(
    tenantId,
    "active",
    adminUserId,
    "tenant.subscription.forced_active",
  );
}

/**
 * Admin override: the newest open invoice is settled without payment proof.
 *
 * A plan invoice then takes the same path a confirmed one does
 * (`applyPaidInvoice`): the subscription moves onto the invoice's plan for the
 * invoice's term and the invoice records the period it bought — so a
 * marked-paid annual invoice is twelve months of service and counts in MRR,
 * where it used to flip `status` and leave plan, period and revenue untouched.
 * With no plan invoice to settle, this only forces the status to active.
 */
export async function markSubscriptionPaid(
  tenantId: string,
  adminUserId: string,
): Promise<void> {
  const settled = await db.transaction(async (tx) => {
    const [open] = await tx
      .select()
      .from(invoices)
      .where(and(eq(invoices.tenantId, tenantId), eq(invoices.status, "open")))
      .orderBy(desc(invoices.createdAt))
      .limit(1);
    const [inv] = open
      ? await tx
          .update(invoices)
          .set({
            status: "paid",
            method: "admin",
            markedBy: adminUserId,
            paidAt: new Date(),
          })
          .where(eq(invoices.id, open.id))
          .returning()
      : [];
    const [sub] = inv?.planId
      ? await tx.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1)
      : await tx
          .update(subscriptions)
          .set({ status: "active" })
          .where(eq(subscriptions.tenantId, tenantId))
          .returning();
    if (!sub) throw new Error("Subscription not found");
    await tx.insert(auditLogs).values({
      tenantId,
      actorUserId: adminUserId,
      action: "tenant.subscription.marked_paid",
      target: sub.id,
    });
    return inv ?? null;
  });
  // After the commit, not inside it: activation runs on its own connection and
  // then stamps this invoice, which would wait forever on a row this
  // transaction still held.
  if (settled?.planId) await applyPaidInvoice(settled);
}
