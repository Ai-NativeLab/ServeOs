import { randomBytes } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { ShippingNotAvailableError } from "@/server/shipping/errors";
import { shippingEnabled } from "@/server/shipping/service";
import { decryptCredentials, encryptCredentials, webhookToken } from "./crypto";
import { CourierError, CourierNotConnectedError, CourierUnavailableError } from "./errors";
import { availableCouriers, courierFor, normaliseCredentials, normaliseJntSettings, COURIER_NAMES, type CourierAccountSettings } from "./registry";
import { courierAccounts, courierWebhookEndpoints, type CourierAccount } from "./schema";
import type { CourierCode, CourierEnvironment, CourierProvider, CourierTransport } from "./types";

/** Injection seam: tests pass a RecordingTransport; production uses fetch. */
export type CourierDeps = { transport?: CourierTransport };

/** What the dashboard may see of an account: never the credentials. */
export type CourierAccountView = {
  id: string;
  courier: CourierCode;
  name: string;
  environment: CourierEnvironment;
  credentialsHint: string;
  lastTestedAt: Date | null;
  lastTestOk: boolean | null;
  webhookUrl: string;
  connectedAt: Date;
};

/** The public origin couriers post webhooks to. */
export function appBaseUrl(): string {
  const explicit = process.env.APP_BASE_URL?.replace(/\/+$/, "");
  if (explicit) return explicit;
  return `https://${process.env.ROOT_DOMAIN ?? "serveos.localhost"}`;
}

export function webhookUrlFor(courier: CourierCode, endpointKey: string): string {
  return `${appBaseUrl()}/api/couriers/${courier}/webhook/${endpointKey}`;
}

function view(a: CourierAccount): CourierAccountView {
  return {
    id: a.id, courier: a.courier, name: COURIER_NAMES[a.courier], environment: a.environment,
    credentialsHint: a.credentialsHint, lastTestedAt: a.lastTestedAt, lastTestOk: a.lastTestOk,
    webhookUrl: webhookUrlFor(a.courier, a.endpointKey), connectedAt: a.createdAt,
  };
}

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

async function requireShipping(tenantId: string): Promise<void> {
  if (!(await shippingEnabled(tenantId))) throw new ShippingNotAvailableError();
}

export async function listCourierAccounts(tenantId: string): Promise<CourierAccountView[]> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select().from(courierAccounts).where(eq(courierAccounts.tenantId, tenantId)).orderBy(asc(courierAccounts.createdAt)));
  return rows.map(view);
}

/** Builds the provider for a stored account. Internal: callers get a provider, never credentials. */
export function providerForAccount(account: CourierAccount, deps: CourierDeps = {}): CourierProvider {
  const credentials = decryptCredentials(account.credentialsCiphertext, { tenantId: account.tenantId, courier: account.courier });
  return courierFor(account.courier, credentials, { environment: account.environment, webhookToken: webhookToken(account.endpointKey) }, account.settings, deps.transport);
}

export async function getCourierAccount(tenantId: string, courier: CourierCode): Promise<CourierAccount> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(courierAccounts).where(and(eq(courierAccounts.tenantId, tenantId), eq(courierAccounts.courier, courier))).limit(1));
  if (!row) throw new CourierNotConnectedError(COURIER_NAMES[courier]);
  return row;
}

export type ConnectCourierInput = {
  courier: CourierCode;
  environment?: CourierEnvironment;
  /** Exactly what the owner typed; validated per courier. */
  fields: Record<string, unknown>;
};

/**
 * Connect (or replace) a courier account. The credentials are TESTED against
 * the courier first and stored only if it accepts them — a typo never sits in
 * the database looking connected. Replacing keeps the same webhook endpoint
 * (couriers already hold that URL); the ciphertext is rewritten whole.
 */
export async function connectCourier(tenantId: string, input: ConnectCourierInput, audit?: AuditActorInput, deps: CourierDeps = {}): Promise<CourierAccountView> {
  await requireShipping(tenantId);
  if (!availableCouriers().includes(input.courier)) throw new CourierUnavailableError(input.courier);
  const environment: CourierEnvironment = input.environment === "sandbox" ? "sandbox" : "production";
  const { credentials, hint } = normaliseCredentials(input.courier, input.fields);
  const settings: CourierAccountSettings = input.courier === "jnt" ? { jnt: normaliseJntSettings(input.fields) } : {};

  const [existing] = await withTenant(tenantId, (tx) =>
    tx.select().from(courierAccounts).where(and(eq(courierAccounts.tenantId, tenantId), eq(courierAccounts.courier, input.courier))).limit(1));
  const endpointKey = existing?.endpointKey ?? randomBytes(32).toString("base64url");
  const ciphertext = encryptCredentials(credentials, { tenantId, courier: input.courier });

  // The network call happens OUTSIDE any transaction.
  const provider = courierFor(input.courier, credentials, { environment, webhookToken: webhookToken(endpointKey) }, settings, deps.transport);
  await provider.testConnection();
  const testedAt = new Date();

  const row = await withTenant(tenantId, async (tx) => {
    const values = {
      tenantId, courier: input.courier, environment, credentialsCiphertext: ciphertext, credentialsHint: hint, settings,
      endpointKey, lastTestedAt: testedAt, lastTestOk: true, connectedByUserId: audit?.actorUserId ?? null, updatedAt: testedAt,
    };
    const [saved] = existing
      ? await tx.update(courierAccounts).set(values).where(eq(courierAccounts.id, existing.id)).returning()
      : await tx.insert(courierAccounts).values(values).returning();
    if (!existing) await tx.insert(courierWebhookEndpoints).values({ endpointKey, tenantId, courier: input.courier });
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "courier.connected", entityType: "courier_account", entityId: saved.id,
      summary: `${COURIER_NAMES[input.courier]} ${existing ? "credentials replaced" : "connected"}`,
      // Never the credentials: the courier, the environment and the hint only.
      metadata: { courier: input.courier, environment, credentialsHint: hint, replaced: Boolean(existing), roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
    return saved;
  });
  return view(row);
}

/** Re-tests stored credentials; records the outcome either way. Returns ok + a safe message. */
export async function testCourierAccount(tenantId: string, courier: CourierCode, audit?: AuditActorInput, deps: CourierDeps = {}): Promise<{ ok: boolean; message: string | null }> {
  const account = await getCourierAccount(tenantId, courier);
  let ok = true;
  let message: string | null = null;
  try {
    await providerForAccount(account, deps).testConnection();
  } catch (e) {
    ok = false;
    message = e instanceof CourierError ? e.message : "The courier could not be reached";
  }
  await withTenant(tenantId, async (tx) => {
    await tx.update(courierAccounts).set({ lastTestedAt: new Date(), lastTestOk: ok, updatedAt: new Date() }).where(eq(courierAccounts.id, account.id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "courier.tested", entityType: "courier_account", entityId: account.id,
      summary: `${COURIER_NAMES[courier]} connection test ${ok ? "passed" : "failed"}`,
      metadata: { courier, ok, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
  });
  return { ok, message };
}

/**
 * Rotates the account's webhook endpoint (review item 10) — an owner action
 * for when the URL or its token may have leaked. A new random endpoint key
 * means a new URL AND a new token (the token is derived from the key). The old
 * key stops working at once: its routing row is deleted and no account holds
 * it any more, so a webhook to it is 404. Audited, without either key.
 *
 * Bosta registers the webhook URL per delivery, so parcels booked before the
 * rotation keep calling the old URL and are refused; the polling worker keeps
 * them in sync. J&T's push URL is set by J&T staff: the merchant gives them the
 * new one.
 */
export async function rotateCourierWebhook(tenantId: string, courier: CourierCode, audit?: AuditActorInput): Promise<CourierAccountView> {
  const account = await getCourierAccount(tenantId, courier);
  const endpointKey = randomBytes(32).toString("base64url");
  // Route first (no RLS, outside the tenant transaction), so the new URL works
  // the moment the account points at it.
  await db.insert(courierWebhookEndpoints).values({ endpointKey, tenantId, courier });
  let row: CourierAccount;
  try {
    row = await withTenant(tenantId, async (tx) => {
      const [saved] = await tx.update(courierAccounts).set({ endpointKey, updatedAt: new Date() })
        .where(and(eq(courierAccounts.id, account.id), eq(courierAccounts.endpointKey, account.endpointKey))).returning();
      if (!saved) throw new CourierError(`${COURIER_NAMES[courier]} changed while rotating — try again`);
      await recordAuditEvent(auditCtx(tenantId, audit), {
        action: "courier.webhook_rotated", entityType: "courier_account", entityId: account.id,
        summary: `${COURIER_NAMES[courier]} webhook URL and token rotated; the old ones no longer work`,
        metadata: { courier, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
      }, tx);
      return saved;
    });
  } catch (e) {
    await deleteWebhookRoute(endpointKey);
    throw e;
  }
  await deleteWebhookRoute(account.endpointKey);
  return view(row);
}

/**
 * Deletes the account (and its ciphertext) and its webhook route. Shipments
 * keep their history — `courier_account_id` is set null — and their sync stops.
 */
export async function disconnectCourier(tenantId: string, courier: CourierCode, audit?: AuditActorInput): Promise<void> {
  const account = await getCourierAccount(tenantId, courier);
  await withTenant(tenantId, async (tx) => {
    await tx.delete(courierAccounts).where(eq(courierAccounts.id, account.id));
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "courier.disconnected", entityType: "courier_account", entityId: account.id,
      summary: `${COURIER_NAMES[courier]} disconnected`,
      metadata: { courier, credentialsHint: account.credentialsHint, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
  });
  // The routing table has no RLS and is written outside the tenant transaction,
  // keyed by the account's own endpoint key.
  await deleteWebhookRoute(account.endpointKey);
}

async function deleteWebhookRoute(endpointKey: string): Promise<void> {
  await db.delete(courierWebhookEndpoints).where(eq(courierWebhookEndpoints.endpointKey, endpointKey));
}

/** Webhook routing: the tenant behind an endpoint key, or null. Read without tenant context by design. */
export async function resolveWebhookEndpoint(courier: CourierCode, endpointKey: string): Promise<{ tenantId: string } | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(endpointKey)) return null;
  const [row] = await db.select().from(courierWebhookEndpoints)
    .where(and(eq(courierWebhookEndpoints.endpointKey, endpointKey), eq(courierWebhookEndpoints.courier, courier))).limit(1);
  return row ? { tenantId: row.tenantId } : null;
}

/** The stored account behind a verified endpoint, read under the tenant's RLS. */
export async function accountForEndpoint(tenantId: string, endpointKey: string): Promise<CourierAccount | null> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(courierAccounts).where(and(eq(courierAccounts.tenantId, tenantId), eq(courierAccounts.endpointKey, endpointKey))).limit(1));
  return row ?? null;
}
