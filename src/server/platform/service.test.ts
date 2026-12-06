import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { users } from "@/server/auth/schema";
import { tenants } from "@/server/tenancy/schema";
import { onboardingApplications } from "@/server/onboarding/schema";
import { subscriptions } from "@/server/subscription/schema";
import { auditLogs } from "./audit.schema";
import { seedDefaultPlans } from "@/server/subscription";
import { registerTenant } from "@/server/onboarding";
import {
  listPendingApplications,
  approveTenant,
  rejectTenant,
  suspendTenant,
} from "./service";
import {
  listTenants,
  getTenantDetail,
  listAuditLogs,
  activateTenant,
  cancelSubscription,
  forceSubscriptionActive,
  markSubscriptionPaid,
} from "./service";

import { plans } from "@/server/subscription/schema";
import { invoices } from "@/server/billing/schema";
import { createPlanInvoice } from "@/server/billing/service";
import { getPlatformMrr } from "@/server/analytics/platform";
import { addTermMonths } from "@/shared/billing-terms";
import { hasFeature } from "@/server/entitlements";
import { runSubscriptionLifecycle } from "@/server/subscription/lifecycle";

async function admin() {
  const [a] = await db
    .insert(users)
    .values({ tenantId: null, name: "Root", email: "root@serveos.com" })
    .returning();
  return a;
}

describe("platform approval", () => {
  it("approves a tenant, activates it, marks the application, and writes an audit log", async () => {
    await seedDefaultPlans();
    const a = await admin();
    const { tenantId } = await registerTenant({
      restaurantName: "R",
      slug: "rest1",
      country: "EG",
      ownerName: "O",
      email: "o@r.com",
      password: "x",
      vertical: "restaurant",
    });

    const pending = await listPendingApplications();
    expect(pending).toHaveLength(1);
    expect(pending[0].tenantId).toBe(tenantId);

    await approveTenant(tenantId, a.id);

    const [t] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
    expect(t.status).toBe("active");
    const [app] = await db
      .select()
      .from(onboardingApplications)
      .where(eq(onboardingApplications.tenantId, tenantId));
    expect(app.status).toBe("approved");
    expect(app.reviewedBy).toBe(a.id);
    const logs = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.tenantId, tenantId));
    expect(logs.map((l) => l.action)).toContain("tenant.approved");
  });

  it("rejects a tenant with notes", async () => {
    await seedDefaultPlans();
    const a = await admin();
    const { tenantId } = await registerTenant({
      restaurantName: "R",
      slug: "rest2",
      country: "EG",
      ownerName: "O",
      email: "o2@r.com",
      password: "x",
      vertical: "restaurant",
    });
    await rejectTenant(tenantId, a.id, "Incomplete details");
    const [t] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
    expect(t.status).toBe("rejected");
    const [app] = await db
      .select()
      .from(onboardingApplications)
      .where(eq(onboardingApplications.tenantId, tenantId));
    expect(app.status).toBe("rejected");
    expect(app.reviewNotes).toBe("Incomplete details");
  });

  it("suspends a tenant and audits it", async () => {
    await seedDefaultPlans();
    const a = await admin();
    const { tenantId } = await registerTenant({
      restaurantName: "R",
      slug: "rest3",
      country: "EG",
      ownerName: "O",
      email: "o3@r.com",
      password: "x",
      vertical: "restaurant",
    });
    await suspendTenant(tenantId, a.id);
    const [t] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
    expect(t.status).toBe("suspended");
    const logs = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.tenantId, tenantId));
    expect(logs.map((l) => l.action)).toContain("tenant.suspended");
  });

  it("throws when approving a non-existent tenant and writes no audit log", async () => {
    const a = await admin();
    const fakeId = "00000000-0000-0000-0000-000000000000";
    await expect(approveTenant(fakeId, a.id)).rejects.toThrow(/not found/i);
    const logs = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.tenantId, fakeId));
    expect(logs).toHaveLength(0);
  });

  it("pending applications include the tenant vertical", async () => {
    await seedDefaultPlans();
    const { tenantId } = await registerTenant({
      restaurantName: "Wood & Co",
      slug: "adm-timber",
      country: "EG",
      ownerName: "O",
      email: "o@adm-timber.com",
      password: "x",
      vertical: "timber",
    });
    const pending = await listPendingApplications();
    const row = pending.find((p) => p.tenantId === tenantId);
    expect(row?.vertical).toBe("timber");
  });
});

describe("platform tenant + billing service", () => {
  it("lists, details, audits, and admin-bills a tenant", async () => {
    await seedDefaultPlans();
    const adminUser = await admin();
    const { tenantId } = await registerTenant({
      restaurantName: "Admin Co",
      slug: "admin-co",
      country: "EG",
      ownerName: "A",
      email: "a@admin.com",
      password: "x",
      vertical: "restaurant",
    });

    const {rows:listed} = await listTenants({ search: "admin-co" });
    expect(listed.find((t) => t.id === tenantId)).toBeTruthy();

    const detail = await getTenantDetail(tenantId);
    expect(detail?.tenant.slug).toBe("admin-co");
    expect(detail?.plan?.key).toBe("basic");
    expect(detail?.branchCount).toBe(0);

    await activateTenant(tenantId, adminUser.id);
    const after = await getTenantDetail(tenantId);
    expect(after?.tenant.status).toBe("active");

    await cancelSubscription(tenantId, adminUser.id);
    let sub = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.tenantId, tenantId));
    expect(sub[0].status).toBe("canceled");

    await forceSubscriptionActive(tenantId, adminUser.id);
    sub = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.tenantId, tenantId));
    expect(sub[0].status).toBe("active");

    await markSubscriptionPaid(tenantId, adminUser.id);
    sub = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.tenantId, tenantId));
    expect(sub[0].status).toBe("active");

    const {rows:logs} = await listAuditLogs({ tenantId });
    expect(logs.length).toBeGreaterThan(0);
    expect(logs[0].tenantName).toBe("Admin Co");
  });

  it("returns null for unknown tenant detail", async () => {
    expect(
      await getTenantDetail("00000000-0000-0000-0000-000000000000"),
    ).toBeNull();
  });
});

describe("platform pagination", () => {
  it("paginates listTenants with limit/offset and reports total", async () => {
    await seedDefaultPlans();
    for (const n of ["pg-a", "pg-b", "pg-c"]) {
      await registerTenant({
        restaurantName: `Page ${n}`,
        slug: n,
        country: "EG",
        ownerName: "O",
        email: `o@${n}.com`,
        password: "x",
        vertical: "restaurant",
      });
    }
    const { rows, total } = await listTenants({ limit: 2, offset: 0 });
    expect(rows.length).toBe(2);
    expect(total).toBeGreaterThanOrEqual(3);
    const second = await listTenants({ limit: 2, offset: 2 });
    expect(second.rows.length).toBeGreaterThanOrEqual(1);
  });

  it("paginates listAuditLogs with limit/offset and reports total", async () => {
    await seedDefaultPlans();
    const a = await admin();
    const { tenantId } = await registerTenant({
      restaurantName: "PgAudit",
      slug: "pg-audit",
      country: "EG",
      ownerName: "O",
      email: "o@pg-audit.com",
      password: "x",
      vertical: "restaurant",
    });
    await suspendTenant(tenantId, a.id);
    await activateTenant(tenantId, a.id);
    const { rows, total } = await listAuditLogs({
      tenantId,
      limit: 1,
      offset: 0,
    });
    expect(rows.length).toBe(1);
    expect(total).toBe(2);
  });
});

describe("marking a subscription paid from the admin console", () => {
  it("settles the open invoice for its term: plan, period and MRR all follow", async () => {
    await seedDefaultPlans();
    const adminUser = await admin();
    const { tenantId } = await registerTenant({
      restaurantName: "Paid Co", slug: "paid-co", country: "EG", ownerName: "O", email: "o@paid.co", password: "x", vertical: "restaurant",
    });
    const [pro] = await db.select().from(plans).where(eq(plans.key, "pro")).limit(1);
    const invoice = await createPlanInvoice(tenantId, pro.id, { term: "annual" });

    await markSubscriptionPaid(tenantId, adminUser.id);

    const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId));
    expect(sub).toMatchObject({ status: "active", planId: pro.id, termMonths: 12 });
    expect(sub.currentPeriodEnd!.getTime()).toBe(addTermMonths(sub.currentPeriodStart!, 12).getTime());
    const [paid] = await db.select().from(invoices).where(eq(invoices.id, invoice.id));
    expect(paid).toMatchObject({ status: "paid", method: "admin", markedBy: adminUser.id });
    expect(paid.periodEnd!.getTime()).toBe(sub.currentPeriodEnd!.getTime());
    expect(await getPlatformMrr()).toBeCloseTo(4790 / 12, 2);
  });
});

describe("forcing a subscription active grants a real period", () => {
  async function tenantOnPro(slug: string) {
    await seedDefaultPlans();
    const { tenantId } = await registerTenant({
      restaurantName: slug, slug, country: "EG", ownerName: "O", email: `o@${slug}.co`, password: "x", vertical: "restaurant",
    });
    const [pro] = await db.select().from(plans).where(eq(plans.key, "pro")).limit(1);
    await db.update(subscriptions)
      .set({ planId: pro.id, status: "suspended", currentPeriodEnd: new Date(Date.now() - 40 * 86_400_000) })
      .where(eq(subscriptions.tenantId, tenantId));
    return tenantId;
  }
  const read = async (tenantId: string) => (await db.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)))[0];

  it("sets the period to one month from now by default, so entitlement and the job agree with the status", async () => {
    const adminUser = await admin();
    const tenantId = await tenantOnPro("force-default");
    expect(await hasFeature(tenantId, "whatsapp")).toBe(false);

    await forceSubscriptionActive(tenantId, adminUser.id);

    const sub = await read(tenantId);
    expect(sub.status).toBe("active");
    expect(sub.currentPeriodEnd!.getTime()).toBe(addTermMonths(sub.currentPeriodStart!, 1).getTime());
    expect(Math.abs(sub.currentPeriodStart!.getTime() - Date.now())).toBeLessThan(5000);
    expect(await hasFeature(tenantId, "whatsapp")).toBe(true);
    // The job leaves it alone now, and will remind and expire it like any other period.
    expect(await runSubscriptionLifecycle()).toMatchObject({ lapsed: 0, suspended: 0, errors: 0 });
    expect((await runSubscriptionLifecycle(new Date(sub.currentPeriodEnd!.getTime() + 1000))).lapsed).toBe(1);
    // Granted, not paid: it is not revenue.
    expect(await getPlatformMrr()).toBe(0);
  });

  it("uses the end date the admin supplies, and refuses one in the past", async () => {
    const adminUser = await admin();
    const tenantId = await tenantOnPro("force-until");
    const until = new Date(Date.now() + 75 * 86_400_000);

    await forceSubscriptionActive(tenantId, adminUser.id, { until });

    expect((await read(tenantId)).currentPeriodEnd!.getTime()).toBe(until.getTime());
    await expect(forceSubscriptionActive(tenantId, adminUser.id, { until: new Date(Date.now() - 1000) })).rejects.toThrow(/future/);
  });

  it("marks paid with no invoice to settle by granting one month, not a bare status", async () => {
    const adminUser = await admin();
    const tenantId = await tenantOnPro("paid-no-invoice");
    await markSubscriptionPaid(tenantId, adminUser.id);
    const sub = await read(tenantId);
    expect(sub.status).toBe("active");
    expect(sub.currentPeriodEnd!.getTime()).toBe(addTermMonths(sub.currentPeriodStart!, 1).getTime());
  });
});
