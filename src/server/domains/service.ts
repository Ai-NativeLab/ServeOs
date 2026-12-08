import { and, eq } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { requireFeature } from "@/server/entitlements";
import { notify } from "@/server/notifications/service";
import { tenants } from "@/server/tenancy/schema";
import { DomainError } from "@/shared/errors";
import { companionOf, normalizeHostname } from "./hostname";
import { clearCustomDomainHostCache } from "./host-lookup";
import type { DomainProvider, ProviderConfig, ProviderDomain } from "./provider";
import { buildDnsRecords, nextStatus, routes } from "./records";
import { customDomains, type CustomDomainRow, type DnsRecord, type DomainRole, type DomainStatus } from "./schema";
import {
  DomainAlreadyConfiguredError, DomainProviderError, DomainTakenError, InvalidDomainError, NoCustomDomainError,
  ProviderRejectedDomainError,
} from "./errors";

/** A dashboard poll re-asks the provider at most this often per store. */
export const REFRESH_THROTTLE_MS = 20_000;

export type DomainDeps = {
  provider: DomainProvider;
  /** The platform root (`ROOT_DOMAIN`): hosts under it can never be claimed. */
  root: string;
  audit?: AuditActorInput;
  now?: Date;
};

export type CustomDomainHostView = {
  hostname: string;
  role: DomainRole;
  status: DomainStatus;
  records: DnsRecord[];
  lastError: string | null;
  lastCheckedAt: Date | null;
};

export type CustomDomainView = {
  /** The primary host. */
  hostname: string;
  /** The primary host's status — the store's domain status. */
  status: DomainStatus;
  /** Healthy and canonical. */
  live: boolean;
  hosts: CustomDomainHostView[];
};

export type StatusTransition = { hostname: string; role: DomainRole; from: DomainStatus; to: DomainStatus };

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

function isUniqueViolation(e: unknown, constraint: string): boolean {
  const err = e as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  return (err.code ?? err.cause?.code) === "23505" && (err.constraint ?? err.cause?.constraint) === constraint;
}

function byRole(rows: CustomDomainRow[]): CustomDomainRow[] {
  return [...rows].sort((a, b) => (a.role === b.role ? 0 : a.role === "primary" ? -1 : 1));
}

function toView(rows: CustomDomainRow[]): CustomDomainView | null {
  const sorted = byRole(rows);
  const primary = sorted[0];
  if (!primary || primary.role !== "primary") return null;
  return {
    hostname: primary.hostname,
    status: primary.status,
    live: primary.status === "certificate_issued",
    hosts: sorted.map((r) => ({
      hostname: r.hostname, role: r.role, status: r.status, records: r.dnsRecords,
      lastError: r.lastError, lastCheckedAt: r.lastCheckedAt,
    })),
  };
}

/**
 * Writes the routing projection on `tenants` (spec D6) from the store's rows,
 * on the caller's transaction, beside the caller's audit event. A host routes
 * only once it has been live; the companion routes only with a routed primary.
 */
async function writeRoutingProjection(tx: Tx, tenantId: string, rows: Pick<CustomDomainRow, "hostname" | "role" | "status">[]): Promise<void> {
  const primary = rows.find((r) => r.role === "primary");
  const alias = rows.find((r) => r.role === "redirect");
  const customDomain = primary && routes(primary.status) ? primary.hostname : null;
  const customDomainAlias = customDomain && alias && routes(alias.status) ? alias.hostname : null;
  await tx.update(tenants)
    .set({ customDomain, customDomainAlias, customDomainLive: primary?.status === "certificate_issued" })
    .where(eq(tenants.id, tenantId));
}

/**
 * Reserves a hostname for this store before anything is registered at the
 * provider. The global unique index makes the claim the arbiter: a host held
 * by any store — as primary or companion — fails here, so the provider is
 * never asked to add (or later remove) a host that is not ours.
 * Returns false when another store holds it.
 */
async function claimHost(tenantId: string, hostname: string, role: DomainRole): Promise<boolean> {
  try {
    await withTenant(tenantId, async (tx) => {
      if (role === "primary") {
        const [existing] = await tx.select({ id: customDomains.id }).from(customDomains)
          .where(and(eq(customDomains.tenantId, tenantId), eq(customDomains.role, "primary"))).limit(1);
        if (existing) throw new DomainAlreadyConfiguredError();
      }
      await tx.insert(customDomains).values({ tenantId, hostname, role, apexName: hostname });
    });
    return true;
  } catch (e) {
    if (isUniqueViolation(e, "custom_domains_hostname")) return false;
    if (isUniqueViolation(e, "custom_domains_one_primary")) throw new DomainAlreadyConfiguredError();
    throw e;
  }
}

/** Undoes `claimHost` for a failed add. */
async function releaseClaims(tenantId: string, hostnames: string[]): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    for (const hostname of hostnames) {
      await tx.delete(customDomains).where(and(eq(customDomains.tenantId, tenantId), eq(customDomains.hostname, hostname)));
    }
  });
}

async function readRows(tenantId: string): Promise<CustomDomainRow[]> {
  return withTenant(tenantId, (tx) => tx.select().from(customDomains).where(eq(customDomains.tenantId, tenantId)));
}

export async function getCustomDomain(tenantId: string): Promise<CustomDomainView | null> {
  return toView(await readRows(tenantId));
}

async function configOrNull(provider: DomainProvider, hostname: string): Promise<ProviderConfig | null> {
  try {
    return await provider.config(hostname);
  } catch (e) {
    if (e instanceof DomainProviderError) return null;
    throw e;
  }
}

/**
 * Adds the store's custom domain (spec D1): validates and normalises the
 * host, claims it (globally unique), registers it at the provider with its
 * www/apex companion as a 308 redirect host, and stores the DNS records the
 * owner must create. Nothing routes until the provider reports it live.
 */
export async function addCustomDomain(tenantId: string, input: string, deps: DomainDeps): Promise<CustomDomainView> {
  await requireFeature(tenantId, "custom_domain");
  const normalized = normalizeHostname(input, deps.root);
  if (!normalized.ok) throw new InvalidDomainError(normalized.reason);
  const hostname = normalized.hostname;
  const now = deps.now ?? new Date();

  if (!(await claimHost(tenantId, hostname, "primary"))) throw new DomainTakenError(hostname);
  const claimed = [hostname];
  const registered: string[] = [];
  const results: { role: DomainRole; domain: ProviderDomain; config: ProviderConfig | null }[] = [];
  try {
    const primary = await deps.provider.add(hostname);
    registered.push(hostname);
    results.push({ role: "primary", domain: primary, config: null });
    const companion = companionOf(primary.name, primary.apexName);
    // A companion another store already holds is skipped, not fatal: the
    // primary is what the owner asked for.
    if (companion && (await claimHost(tenantId, companion, "redirect"))) {
      claimed.push(companion);
      try {
        const redirect = await deps.provider.add(companion, { redirectTo: hostname });
        registered.push(companion);
        results.push({ role: "redirect", domain: redirect, config: null });
      } catch (e) {
        // Same rule at the provider: a companion it says is someone else's
        // (or refuses) is dropped; any other failure fails the add.
        if (!(e instanceof DomainTakenError || e instanceof ProviderRejectedDomainError)) throw e;
        await releaseClaims(tenantId, [companion]);
        claimed.pop();
      }
    }
  } catch (e) {
    for (const h of registered) await deps.provider.remove(h).catch(() => undefined);
    await releaseClaims(tenantId, claimed);
    throw e;
  }
  for (const r of results) r.config = await configOrNull(deps.provider, r.domain.name);

  const rows = await withTenant(tenantId, async (tx) => {
    const written: CustomDomainRow[] = [];
    for (const { role, domain, config } of results) {
      const name = role === "primary" ? hostname : claimed[1];
      const status = nextStatus("pending", false, domain.verified, config?.misconfigured ?? true);
      const [row] = await tx.update(customDomains).set({
        apexName: domain.apexName,
        status,
        verification: domain.verification,
        dnsRecords: buildDnsRecords(name, domain.apexName, domain.verification, config),
        lastCheckedAt: now,
        verifiedAt: domain.verified ? now : null,
        liveAt: status === "certificate_issued" ? now : null,
        updatedAt: now,
      }).where(and(eq(customDomains.tenantId, tenantId), eq(customDomains.hostname, name))).returning();
      written.push(row);
    }
    await writeRoutingProjection(tx, tenantId, written);
    await recordAuditEvent(auditCtx(tenantId, deps.audit), {
      action: "domain.added", entityType: "custom_domain", entityId: hostname,
      summary: `Custom domain ${hostname} added`,
      metadata: { hosts: written.map((r) => ({ hostname: r.hostname, role: r.role, status: r.status })), roleKey: deps.audit?.roleKey ?? null },
      actorType: deps.audit?.actorType,
    }, tx);
    return written;
  });
  clearCustomDomainHostCache();
  return toView(rows)!;
}

/**
 * Re-checks every host of the store with the provider (verify + config),
 * moves statuses along the state machine (spec D7), rebuilds the records and
 * the routing projection. A provider failure is recorded on the host and
 * leaves its status alone. Throttled to one provider round per
 * REFRESH_THROTTLE_MS unless `force`.
 */
export async function refreshCustomDomain(
  tenantId: string,
  deps: DomainDeps & { force?: boolean },
): Promise<{ view: CustomDomainView; transitions: StatusTransition[] }> {
  await requireFeature(tenantId, "custom_domain");
  const now = deps.now ?? new Date();
  const current = await readRows(tenantId);
  if (!toView(current)) throw new NoCustomDomainError();
  const fresh = current.every((r) => r.lastCheckedAt && now.getTime() - r.lastCheckedAt.getTime() < REFRESH_THROTTLE_MS);
  if (!deps.force && fresh) return { view: toView(current)!, transitions: [] };

  const checks: { row: CustomDomainRow; domain?: ProviderDomain; config?: ProviderConfig; error?: string }[] = [];
  for (const row of current) {
    try {
      const domain = await deps.provider.verify(row.hostname);
      const config = await deps.provider.config(row.hostname);
      checks.push({ row, domain, config });
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      checks.push({ row, error: e.messageFor("en") });
    }
  }

  const result = await withTenant(tenantId, async (tx) => {
    const transitions: StatusTransition[] = [];
    const written: CustomDomainRow[] = [];
    for (const { row, domain, config, error } of checks) {
      if (!domain || !config) {
        const [r] = await tx.update(customDomains).set({ lastError: error ?? null, lastCheckedAt: now, updatedAt: now })
          .where(eq(customDomains.id, row.id)).returning();
        written.push(r);
        continue;
      }
      const status = nextStatus(row.status, row.liveAt !== null, domain.verified, config.misconfigured);
      if (status !== row.status) transitions.push({ hostname: row.hostname, role: row.role, from: row.status, to: status });
      const [r] = await tx.update(customDomains).set({
        apexName: domain.apexName,
        status,
        verification: domain.verification,
        dnsRecords: buildDnsRecords(row.hostname, domain.apexName, domain.verification, config),
        lastError: null,
        lastCheckedAt: now,
        verifiedAt: domain.verified ? (row.verifiedAt ?? now) : row.verifiedAt,
        liveAt: status === "certificate_issued" ? (row.liveAt ?? now) : row.liveAt,
        misconfiguredSince: status === "misconfigured" ? (row.misconfiguredSince ?? now) : null,
        alertedAt: status === "misconfigured" ? row.alertedAt : null,
        updatedAt: now,
      }).where(eq(customDomains.id, row.id)).returning();
      written.push(r);
    }
    await writeRoutingProjection(tx, tenantId, written);
    if (transitions.length > 0) {
      await recordAuditEvent(auditCtx(tenantId, deps.audit), {
        action: "domain.status_changed", entityType: "custom_domain", entityId: toView(written)!.hostname,
        summary: transitions.map((t) => `${t.hostname}: ${t.from} → ${t.to}`).join("; "),
        metadata: { transitions, roleKey: deps.audit?.roleKey ?? null },
        actorType: deps.audit?.actorType ?? (deps.audit ? undefined : "system"),
      }, tx);
    }
    return { view: toView(written)!, transitions };
  });
  // This instance routes the change at once; others within the lookup's TTL.
  if (result.transitions.length > 0) clearCustomDomainHostCache();
  return result;
}

/**
 * Removes the store's custom domain (spec D8). The provider goes first: if it
 * refuses, nothing local changes, so a host is never left registered at the
 * provider with no store holding its claim.
 */
export async function removeCustomDomain(tenantId: string, deps: DomainDeps): Promise<void> {
  const rows = await readRows(tenantId);
  const view = toView(rows);
  if (!view) throw new NoCustomDomainError();
  for (const host of [...view.hosts].reverse()) await deps.provider.remove(host.hostname);

  await withTenant(tenantId, async (tx) => {
    await tx.delete(customDomains).where(eq(customDomains.tenantId, tenantId));
    await writeRoutingProjection(tx, tenantId, []);
    await recordAuditEvent(auditCtx(tenantId, deps.audit), {
      action: "domain.removed", entityType: "custom_domain", entityId: view.hostname,
      summary: `Custom domain ${view.hostname} removed`,
      metadata: { hosts: view.hosts.map((h) => h.hostname), roleKey: deps.audit?.roleKey ?? null },
      actorType: deps.audit?.actorType,
    }, tx);
  });
  clearCustomDomainHostCache();
}

/**
 * The plan no longer includes custom domains (spec D8): every host goes to
 * `disabled`, routing is cleared, the owners are told. The rows — and so the
 * hostname claim — and the provider registration are KEPT, so an upgrade and
 * the next check restore the domain without new DNS work. Returns whether
 * anything changed (an already-disabled domain is left alone).
 */
export async function disableCustomDomain(tenantId: string, now: Date = new Date()): Promise<boolean> {
  const changed = await withTenant(tenantId, async (tx) => {
    const rows = await tx.select().from(customDomains).where(eq(customDomains.tenantId, tenantId));
    const view = toView(rows);
    if (!view || rows.every((r) => r.status === "disabled")) return false;
    const written = await tx.update(customDomains)
      .set({ status: "disabled", misconfiguredSince: null, alertedAt: null, updatedAt: now })
      .where(eq(customDomains.tenantId, tenantId)).returning();
    await writeRoutingProjection(tx, tenantId, written);
    await recordAuditEvent(auditCtx(tenantId), {
      action: "domain.disabled", entityType: "custom_domain", entityId: view.hostname,
      summary: `Custom domain ${view.hostname} switched off: the plan no longer includes custom domains`,
      metadata: { previous: rows.map((r) => ({ hostname: r.hostname, status: r.status })) },
      actorType: "system",
    }, tx);
    await notify({ tenantId }, {
      type: "system_alert", severity: "warning",
      title: "Custom domain switched off",
      body: `Your plan no longer includes a custom domain, so ${view.hostname} has been switched off. Your store is still online at its original address. Upgrade your plan to turn the domain back on — your DNS records can stay as they are.`,
      entityType: "custom_domain", entityId: view.hostname,
      targets: [{ role: "owner" }], channels: ["in_app", "email"],
      emailTemplate: "domain_disabled",
      emailPayload: { Domain: view.hostname, Reason: "Your plan no longer includes a custom domain" },
    }, tx);
    return true;
  });
  if (changed) clearCustomDomainHostCache();
  return changed;
}

/**
 * Tells the owners — once per episode — that their live domain has become
 * misconfigured (spec D11). The episode ends when a check finds the domain
 * healthy again (`refreshCustomDomain` clears `alertedAt`), so a domain that
 * breaks twice alerts twice, and one that stays broken alerts once.
 */
export async function alertMisconfiguredDomain(tenantId: string, now: Date = new Date()): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const [primary] = await tx.select().from(customDomains)
      .where(and(eq(customDomains.tenantId, tenantId), eq(customDomains.role, "primary"))).limit(1);
    if (!primary || primary.status !== "misconfigured" || primary.alertedAt) return false;
    await tx.update(customDomains).set({ alertedAt: now, updatedAt: now }).where(eq(customDomains.id, primary.id));
    await recordAuditEvent(auditCtx(tenantId), {
      action: "domain.alert_sent", entityType: "custom_domain", entityId: primary.hostname,
      summary: `Owners alerted: ${primary.hostname} is misconfigured`,
      metadata: { misconfiguredSince: primary.misconfiguredSince?.toISOString() ?? null },
      actorType: "system",
    }, tx);
    await notify({ tenantId }, {
      type: "system_alert", severity: "warning",
      title: "Your custom domain needs attention",
      body: `${primary.hostname} no longer points to your store correctly — a DNS record was probably changed or removed. Your store still works at its original address. Open Settings → Domain to see the records to put back.`,
      entityType: "custom_domain", entityId: primary.hostname,
      targets: [{ role: "owner" }], channels: ["in_app", "email"],
      emailTemplate: "domain_misconfigured",
      emailPayload: { Domain: primary.hostname, "What to do": "Open Settings → Domain in your dashboard and restore the DNS records shown there." },
    }, tx);
    return true;
  });
}
