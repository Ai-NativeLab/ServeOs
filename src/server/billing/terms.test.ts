import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { plans, subscriptions } from "@/server/subscription/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { PlanPriceUnavailableError } from "@/server/subscription/errors";
import { addTermMonths } from "@/shared/billing-terms";
import { createPlanInvoice, submitInvoiceProof, confirmInvoice } from "./service";
import { ManualBillingProvider } from "./manual-provider";
import type { BillingProvider, CreateInvoiceInput } from "./provider";

async function adminUser() {
  const [a] = await db.insert(users).values({ tenantId: null, name: "Root", email: `root-${crypto.randomUUID()}@serveos.com` }).returning();
  return a;
}

async function setup(slug: string, country: "EG" | "SA" = "EG") {
  const [t] = await db.insert(tenants)
    .values({ slug, name: "T", country, currency: country === "SA" ? "SAR" : "EGP" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "basic");
  const [pro] = await db.select().from(plans).where(eq(plans.key, "pro")).limit(1);
  return { t, pro };
}

async function payInFull(tenantId: string, invoiceId: string) {
  await submitInvoiceProof(tenantId, invoiceId, { reference: "REF", screenshotUrl: null });
  return confirmInvoice(tenantId, invoiceId, (await adminUser()).id);
}

describe("billing terms on plan invoices", () => {
  it("invoices the whole term at the discount the pricing page shows", async () => {
    const { t, pro } = await setup("term1");
    const inv = await createPlanInvoice(t.id, pro.id, { term: "annual" });
    expect(inv.amount).toBe("4790.00"); // 499 × 12 × 0.8
    expect(inv.term).toBe("annual");
    expect(inv.termMonths).toBe(12);
    expect(inv.currency).toBe("EGP");
  });

  it("invoices a Saudi tenant in SAR from the plan's SAR price", async () => {
    const { t, pro } = await setup("term2", "SA");
    const inv = await createPlanInvoice(t.id, pro.id, { term: "quarterly" });
    expect(inv.currency).toBe("SAR");
    expect(inv.amount).toBe("117.00"); // 39 × 3
  });

  it("raises no invoice when the plan has no price in the tenant's currency", async () => {
    const { t, pro } = await setup("term3");
    await db.update(tenants).set({ currency: "AED" }).where(eq(tenants.id, t.id));
    await expect(createPlanInvoice(t.id, pro.id, { term: "quarterly" })).rejects.toBeInstanceOf(PlanPriceUnavailableError);
  });

  it("activates the subscription for the length of the term it paid for", async () => {
    const { t, pro } = await setup("term4");
    const inv = await createPlanInvoice(t.id, pro.id, { term: "halfYearly" });
    const paid = await payInFull(t.id, inv.id);

    const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.tenantId, t.id)).limit(1);
    expect(sub.status).toBe("active");
    expect(sub.termMonths).toBe(6);
    expect(sub.currentPeriodEnd!.getTime()).toBe(addTermMonths(sub.currentPeriodStart!, 6).getTime());
    // The invoice records the period it bought — the history MRR is read from.
    expect(paid.periodStart!.getTime()).toBe(sub.currentPeriodStart!.getTime());
    expect(paid.periodEnd!.getTime()).toBe(sub.currentPeriodEnd!.getTime());
  });

  it("extends from the end of the paid period when an active plan is renewed early", async () => {
    const { t, pro } = await setup("term5");
    await payInFull(t.id, (await createPlanInvoice(t.id, pro.id, { term: "quarterly" })).id);
    const [first] = await db.select().from(subscriptions).where(eq(subscriptions.tenantId, t.id)).limit(1);

    const renewal = await payInFull(t.id, (await createPlanInvoice(t.id, pro.id, { term: "quarterly" })).id);

    const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.tenantId, t.id)).limit(1);
    expect(sub.currentPeriodEnd!.getTime()).toBe(addTermMonths(first.currentPeriodEnd!, 3).getTime());
    expect(renewal.periodStart!.getTime()).toBe(first.currentPeriodEnd!.getTime());
  });

  it("records an audit event when an invoice is raised", async () => {
    const { t, pro } = await setup("term6");
    const inv = await createPlanInvoice(t.id, pro.id, { term: "quarterly" });
    const events = await withTenant(t.id, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "billing.invoice_created"), eq(auditEvents.entityId, inv.id))));
    expect(events).toHaveLength(1);
  });

  it("raises the invoice through the BillingProvider it is given", async () => {
    const { t, pro } = await setup("term7");
    const seen: CreateInvoiceInput[] = [];
    const manual = new ManualBillingProvider();
    const spy: BillingProvider = {
      name: "spy",
      createInvoice: (input) => { seen.push(input); return manual.createInvoice(input); },
      settleInvoice: (...args) => manual.settleInvoice(...args),
    };
    await createPlanInvoice(t.id, pro.id, { term: "annual", provider: spy });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ tenantId: t.id, planId: pro.id, amount: "4790.00", currency: "EGP", term: "annual", termMonths: 12 });
  });
});
