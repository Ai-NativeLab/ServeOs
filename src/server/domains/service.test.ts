import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { seedDefaultPlans, startTrial } from "@/server/subscription";
import { FeatureNotAvailableError } from "@/server/entitlements";
import { FakeDomainProvider } from "./fake-provider";
import { customDomains } from "./schema";
import {
  addCustomDomain, refreshCustomDomain, removeCustomDomain, getCustomDomain,
} from "./service";
import {
  DomainAlreadyConfiguredError, DomainTakenError, InvalidDomainError, NoCustomDomainError, DomainProviderError,
} from "./errors";

const ROOT = "serveos.tech";
const audit = { actorUserId: null, fingerprint: emptyFingerprint(), roleKey: "owner" };

async function tenant(slug: string, plan = "enterprise") {
  await seedDefaultPlans();
  const [t] = await db.insert(tenants).values({ slug, name: slug, country: "EG", status: "active" }).returning();
  await startTrial(t.id, plan);
  return t;
}
const tenantRow = async (id: string) => (await db.select().from(tenants).where(eq(tenants.id, id)))[0];
const actions = async (tenantId: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);

let provider: FakeDomainProvider;
beforeEach(() => {
  provider = new FakeDomainProvider();
});
const deps = () => ({ provider, root: ROOT, audit });

describe("addCustomDomain", () => {
  it("registers a www primary with its apex as a 308 redirect host, shows records, routes nothing yet", async () => {
    const t = await tenant("roma");
    const view = await addCustomDomain(t.id, "https://WWW.MyStore.com/", deps());

    expect(provider.calls.filter((c) => c.op === "add")).toEqual([
      { op: "add", name: "www.mystore.com" },
      { op: "add", name: "mystore.com", redirectTo: "www.mystore.com" },
    ]);
    expect(view.hostname).toBe("www.mystore.com");
    expect(view.status).toBe("pending");
    expect(view.hosts.map((h) => [h.hostname, h.role])).toEqual([["www.mystore.com", "primary"], ["mystore.com", "redirect"]]);
    const primary = view.hosts[0];
    expect(primary.records).toEqual([
      { type: "TXT", host: "_vercel.mystore.com", name: "_vercel", value: "vc-domain-verify=www.mystore.com,fake0001", purpose: "ownership" },
      { type: "CNAME", host: "www.mystore.com", name: "www", value: "fake-project.vercel-dns.invalid", purpose: "routing" },
    ]);
    expect(view.hosts[1].records.find((r) => r.purpose === "routing")).toEqual(
      { type: "A", host: "mystore.com", name: "@", value: "203.0.113.10", purpose: "routing" },
    );

    const row = await tenantRow(t.id);
    expect(row.customDomain).toBeNull();
    expect(row.customDomainAlias).toBeNull();
    expect(row.customDomainLive).toBe(false);
    expect(await actions(t.id)).toContain("domain.added");
  });

  it("gives a non-www subdomain no companion", async () => {
    const t = await tenant("roma");
    const view = await addCustomDomain(t.id, "shop.mystore.com.eg", deps());
    expect(view.hosts.map((h) => h.hostname)).toEqual(["shop.mystore.com.eg"]);
  });

  it("is gated by the custom_domain plan feature", async () => {
    const t = await tenant("roma", "basic");
    await expect(addCustomDomain(t.id, "www.mystore.com", deps())).rejects.toBeInstanceOf(FeatureNotAvailableError);
    expect(provider.calls).toEqual([]);
  });

  it("rejects invalid, IP and platform hosts before touching the provider", async () => {
    const t = await tenant("roma");
    for (const bad of ["not a domain", "10.0.0.1", "roma.serveos.tech", "serveos.tech"]) {
      await expect(addCustomDomain(t.id, bad, deps())).rejects.toBeInstanceOf(InvalidDomainError);
    }
    expect(provider.calls).toEqual([]);
  });

  it("allows one custom domain per store", async () => {
    const t = await tenant("roma");
    await addCustomDomain(t.id, "www.mystore.com", deps());
    await expect(addCustomDomain(t.id, "www.other.com", deps())).rejects.toBeInstanceOf(DomainAlreadyConfiguredError);
  });

  it("keeps a host unique across all stores, without touching the provider for the loser", async () => {
    const a = await tenant("roma");
    const b = await tenant("nobio");
    await addCustomDomain(a.id, "www.mystore.com", deps());
    const before = provider.calls.length;
    await expect(addCustomDomain(b.id, "WWW.MYSTORE.COM", deps())).rejects.toBeInstanceOf(DomainTakenError);
    // Nor may b take a's redirect companion as its primary.
    await expect(addCustomDomain(b.id, "mystore.com", deps())).rejects.toBeInstanceOf(DomainTakenError);
    expect(provider.calls.length).toBe(before);
  });

  it("maps a host taken on another provider project to DomainTakenError and releases the claim", async () => {
    const t = await tenant("roma");
    provider.takenElsewhere.add("www.taken.com");
    await expect(addCustomDomain(t.id, "www.taken.com", deps())).rejects.toBeInstanceOf(DomainTakenError);
    expect(await withTenant(t.id, (tx) => tx.select().from(customDomains))).toEqual([]);
  });

  it("skips a companion the provider says is taken elsewhere, keeping the primary", async () => {
    const t = await tenant("roma");
    provider.takenElsewhere.add("mystore.com");
    const view = await addCustomDomain(t.id, "www.mystore.com", deps());
    expect(view.hosts.map((h) => h.hostname)).toEqual(["www.mystore.com"]);
    // The skipped companion's claim is released, so it is not held by this store.
    expect((await withTenant(t.id, (tx) => tx.select().from(customDomains))).map((r) => r.hostname)).toEqual(["www.mystore.com"]);
  });

  it("rolls back fully when the provider fails mid-way", async () => {
    const t = await tenant("roma");
    provider.failNext("add");
    await expect(addCustomDomain(t.id, "www.mystore.com", deps())).rejects.toBeInstanceOf(DomainProviderError);
    expect(await withTenant(t.id, (tx) => tx.select().from(customDomains))).toEqual([]);
    // And it can be added afterwards.
    await expect(addCustomDomain(t.id, "www.mystore.com", deps())).resolves.toMatchObject({ status: "pending" });
  });
});

describe("refreshCustomDomain", () => {
  it("walks pending → verified → certificate_issued and only then routes and canonicalises", async () => {
    const t = await tenant("roma");
    await addCustomDomain(t.id, "www.mystore.com", deps());

    expect((await refreshCustomDomain(t.id, { ...deps(), force: true })).view.status).toBe("pending");

    provider.setOwnershipVerified("www.mystore.com");
    provider.setOwnershipVerified("mystore.com");
    const verified = await refreshCustomDomain(t.id, { ...deps(), force: true });
    expect(verified.view.status).toBe("verified");
    expect(verified.view.hosts[0].records.map((r) => r.purpose)).toEqual(["routing"]); // TXT no longer needed
    expect((await tenantRow(t.id)).customDomain).toBeNull(); // verified ownership alone does not route

    provider.setDnsConfigured("www.mystore.com");
    provider.setDnsConfigured("mystore.com");
    const live = await refreshCustomDomain(t.id, { ...deps(), force: true });
    expect(live.view.status).toBe("certificate_issued");
    expect(live.view.live).toBe(true);
    const row = await tenantRow(t.id);
    expect(row).toMatchObject({ customDomain: "www.mystore.com", customDomainAlias: "mystore.com", customDomainLive: true });
    expect(await actions(t.id)).toContain("domain.status_changed");
  });

  it("marks a live domain misconfigured when DNS breaks: still routed, no longer canonical", async () => {
    const t = await tenant("roma");
    await addCustomDomain(t.id, "shop.mystore.com", deps());
    provider.setOwnershipVerified("shop.mystore.com");
    provider.setDnsConfigured("shop.mystore.com");
    await refreshCustomDomain(t.id, { ...deps(), force: true });

    provider.setDnsConfigured("shop.mystore.com", false);
    const r = await refreshCustomDomain(t.id, { ...deps(), force: true });
    expect(r.view.status).toBe("misconfigured");
    expect(r.transitions).toEqual([{ hostname: "shop.mystore.com", role: "primary", from: "certificate_issued", to: "misconfigured" }]);
    expect(await tenantRow(t.id)).toMatchObject({ customDomain: "shop.mystore.com", customDomainLive: false });

    provider.setDnsConfigured("shop.mystore.com", true);
    expect((await refreshCustomDomain(t.id, { ...deps(), force: true })).view.status).toBe("certificate_issued");
    expect((await tenantRow(t.id)).customDomainLive).toBe(true);
  });

  it("routes the redirect companion only once the companion itself is live", async () => {
    const t = await tenant("roma");
    await addCustomDomain(t.id, "www.mystore.com", deps());
    provider.setOwnershipVerified("www.mystore.com");
    provider.setDnsConfigured("www.mystore.com");
    await refreshCustomDomain(t.id, { ...deps(), force: true });
    expect(await tenantRow(t.id)).toMatchObject({ customDomain: "www.mystore.com", customDomainAlias: null });
  });

  it("throttles provider rounds unless forced", async () => {
    const t = await tenant("roma");
    await addCustomDomain(t.id, "shop.mystore.com", deps());
    const before = provider.calls.length;
    await refreshCustomDomain(t.id, deps());
    expect(provider.calls.length).toBe(before); // added moments ago
  });

  it("records a provider failure on the host and keeps its status", async () => {
    const t = await tenant("roma");
    await addCustomDomain(t.id, "shop.mystore.com", deps());
    provider.failNext("verify");
    const r = await refreshCustomDomain(t.id, { ...deps(), force: true });
    expect(r.view.status).toBe("pending");
    expect(r.view.hosts[0].lastError).toMatch(/provider/i);
  });

  it("throws when the store has no domain", async () => {
    const t = await tenant("roma");
    await expect(refreshCustomDomain(t.id, deps())).rejects.toBeInstanceOf(NoCustomDomainError);
  });
});

describe("removeCustomDomain", () => {
  it("removes both hosts from the provider, deletes the rows, clears routing and audits", async () => {
    const t = await tenant("roma");
    await addCustomDomain(t.id, "www.mystore.com", deps());
    for (const h of ["www.mystore.com", "mystore.com"]) { provider.setOwnershipVerified(h); provider.setDnsConfigured(h); }
    await refreshCustomDomain(t.id, { ...deps(), force: true });

    await removeCustomDomain(t.id, deps());
    expect(provider.domains.size).toBe(0);
    expect(await getCustomDomain(t.id)).toBeNull();
    expect(await tenantRow(t.id)).toMatchObject({ customDomain: null, customDomainAlias: null, customDomainLive: false });
    expect(await actions(t.id)).toContain("domain.removed");
  });

  it("keeps everything when the provider refuses, so nothing is left orphaned at the provider", async () => {
    const t = await tenant("roma");
    await addCustomDomain(t.id, "shop.mystore.com", deps());
    provider.failNext("remove");
    await expect(removeCustomDomain(t.id, deps())).rejects.toBeInstanceOf(DomainProviderError);
    expect(await getCustomDomain(t.id)).not.toBeNull();
  });

  it("frees the host for another store", async () => {
    const a = await tenant("roma");
    const b = await tenant("nobio");
    await addCustomDomain(a.id, "shop.mystore.com", deps());
    await removeCustomDomain(a.id, deps());
    await expect(addCustomDomain(b.id, "shop.mystore.com", deps())).resolves.toMatchObject({ hostname: "shop.mystore.com" });
  });
});

describe("custom_domains RLS", () => {
  it("isolates rows per store and fails closed outside withTenant", async () => {
    const a = await tenant("roma");
    const b = await tenant("nobio");
    await addCustomDomain(a.id, "shop.mystore.com", deps());
    expect((await withTenant(a.id, (tx) => tx.select().from(customDomains))).length).toBe(1);
    expect((await withTenant(b.id, (tx) => tx.select().from(customDomains))).length).toBe(0);
    expect((await db.select().from(customDomains)).length).toBe(0);
    expect(await getCustomDomain(b.id)).toBeNull();
  });
});
