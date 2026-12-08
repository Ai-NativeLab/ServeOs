import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users, roles, userRoles } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { notifications, notificationOutbox } from "@/server/notifications/schema";
import { plans, subscriptions } from "@/server/subscription/schema";
import { seedDefaultPlans, startTrial } from "@/server/subscription";
import { FakeDomainProvider } from "./fake-provider";
import { addCustomDomain, refreshCustomDomain, getCustomDomain } from "./service";
import { checkAllCustomDomains } from "./sweep";

const ROOT = "serveos.tech";
const audit = { actorUserId: null, fingerprint: emptyFingerprint(), roleKey: "owner" };

async function store(slug: string) {
  await seedDefaultPlans();
  const [t] = await db.insert(tenants).values({ slug, name: slug, country: "EG", status: "active" }).returning();
  await startTrial(t.id, "enterprise");
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `owner-${slug}@x.com`, status: "active" }).returning();
  const [r] = await db.insert(roles).values({ tenantId: t.id, key: "owner", name: "owner" }).returning();
  await db.insert(userRoles).values({ userId: u.id, roleId: r.id });
  return t.id;
}

let provider: FakeDomainProvider;
beforeEach(() => {
  provider = new FakeDomainProvider();
});

async function live(tenantId: string, host: string) {
  await addCustomDomain(tenantId, host, { provider, root: ROOT, audit });
  provider.setOwnershipVerified(host);
  provider.setDnsConfigured(host);
  await refreshCustomDomain(tenantId, { provider, root: ROOT, audit, force: true });
}

const ownerAlerts = (tenantId: string) =>
  withTenant(tenantId, (tx) => tx.select().from(notifications).where(eq(notifications.targetRole, "owner")));
const outbox = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(notificationOutbox));
const actions = async (tenantId: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
const tenantRow = async (id: string) => (await db.select().from(tenants).where(eq(tenants.id, id)))[0];

describe("checkAllCustomDomains", () => {
  it("re-verifies live domains and alerts the owner once when one becomes misconfigured", async () => {
    const roma = await store("roma");
    await live(roma, "shop.roma.com");

    expect(await checkAllCustomDomains(provider, { root: ROOT })).toMatchObject({ checked: 1, alerted: 0, failed: 0 });
    expect(await ownerAlerts(roma)).toEqual([]);

    provider.setDnsConfigured("shop.roma.com", false);
    expect(await checkAllCustomDomains(provider, { root: ROOT })).toMatchObject({ checked: 1, alerted: 1 });
    expect((await getCustomDomain(roma))?.status).toBe("misconfigured");
    const alerts = await ownerAlerts(roma);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ type: "system_alert", severity: "warning", entityType: "custom_domain", entityId: "shop.roma.com" });
    expect(alerts[0].body).toContain("shop.roma.com");
    const mails = await outbox(roma);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ toEmail: "owner-roma@x.com", template: "domain_misconfigured" });
    expect(await actions(roma)).toContain("domain.alert_sent");

    // Still broken tomorrow: no second alert for the same episode.
    expect(await checkAllCustomDomains(provider, { root: ROOT })).toMatchObject({ alerted: 0 });
    expect(await ownerAlerts(roma)).toHaveLength(1);

    // Fixed, then broken again: a new episode, a new alert.
    provider.setDnsConfigured("shop.roma.com", true);
    await checkAllCustomDomains(provider, { root: ROOT });
    expect((await getCustomDomain(roma))?.status).toBe("certificate_issued");
    provider.setDnsConfigured("shop.roma.com", false);
    expect(await checkAllCustomDomains(provider, { root: ROOT })).toMatchObject({ alerted: 1 });
    expect(await ownerAlerts(roma)).toHaveLength(2);
  });

  it("switches the domain off when the plan no longer includes it, keeping the claim and the provider registration", async () => {
    const roma = await store("roma");
    await live(roma, "shop.roma.com");
    const [basic] = await db.select().from(plans).where(eq(plans.key, "basic"));
    await db.update(subscriptions).set({ planId: basic.id }).where(eq(subscriptions.tenantId, roma));

    expect(await checkAllCustomDomains(provider, { root: ROOT })).toMatchObject({ disabled: 1 });
    expect((await getCustomDomain(roma))?.status).toBe("disabled");
    expect(await tenantRow(roma)).toMatchObject({ customDomain: null, customDomainAlias: null, customDomainLive: false });
    expect(provider.domains.has("shop.roma.com")).toBe(true);
    expect(provider.calls.some((c) => c.op === "remove")).toBe(false);
    expect(await actions(roma)).toContain("domain.disabled");
    expect((await ownerAlerts(roma)).map((n) => n.title)).toEqual(["Custom domain switched off"]);

    // Already off: nothing more happens.
    expect(await checkAllCustomDomains(provider, { root: ROOT })).toMatchObject({ disabled: 0 });
    expect(await ownerAlerts(roma)).toHaveLength(1);

    // Back on a plan with the feature: the next sweep restores it.
    const [enterprise] = await db.select().from(plans).where(eq(plans.key, "enterprise"));
    await db.update(subscriptions).set({ planId: enterprise.id }).where(eq(subscriptions.tenantId, roma));
    await checkAllCustomDomains(provider, { root: ROOT });
    expect((await getCustomDomain(roma))?.status).toBe("certificate_issued");
    expect(await tenantRow(roma)).toMatchObject({ customDomain: "shop.roma.com", customDomainLive: true });
  });

  it("one store's provider failure does not stop the others", async () => {
    const roma = await store("roma");
    const nobio = await store("nobio");
    await live(roma, "shop.roma.com");
    await live(nobio, "shop.nobio.com");
    provider.failNext("verify");
    const res = await checkAllCustomDomains(provider, { root: ROOT });
    expect(res).toMatchObject({ checked: 2, failed: 0 });
    expect(provider.calls.filter((c) => c.op === "config").length).toBeGreaterThanOrEqual(1);
  });

  it("skips stores without a domain and does nothing without a provider", async () => {
    await store("roma");
    expect(await checkAllCustomDomains(provider, { root: ROOT })).toMatchObject({ checked: 0 });
    expect(await checkAllCustomDomains(null, { root: ROOT })).toEqual({ skipped: "no_provider" });
  });
});
