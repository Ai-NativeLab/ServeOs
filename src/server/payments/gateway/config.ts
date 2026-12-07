import { and, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { paymentGatewayConfigs, paymentGatewayAccounts, type PaymentGatewayConfig } from "./schema";
import { sealCredentials, openCredentials, credentialsKeyConfigured } from "./credentials";
import { buildGateway, type GatewayConnection } from "./registry";
import { GatewayAccountInUseError, GatewayConfigInvalidError, GatewayConnectionTestError, GatewayNotConnectedError } from "./errors";
import type { GatewayMethod, GatewayMode, GatewayProvider, PaymentGateway } from "./types";
import { mintPreviewToken, PREVIEW_TTL_MS } from "./preview";

/**
 * Connecting, testing and disconnecting a tenant's OWN gateway account (#49,
 * addendum §A4/§A8). Owner-only at the action layer (`payments:manage`).
 *
 * SECRETS NEVER LEAVE THIS FILE IN THE CLEAR except into `buildGateway`. No
 * audit metadata, error, return value or log line here carries one; the
 * dashboard reads `getGatewaySummary`, which has no secret field at all.
 */

export type GatewayActor = { tenantId: string; userId: string; fingerprint?: AuditFingerprint };

export type ConnectGatewayInput = {
  provider: GatewayProvider;
  mode: GatewayMode;
  secretKey: string;
  publicKey: string;
  apiKey: string;
  hmacSecret: string;
  cardIntegrationId?: string | null;
  walletIntegrationId?: string | null;
  paymentWindowMinutes?: number;
};

export type GatewaySummary = {
  provider: GatewayProvider;
  mode: GatewayMode;
  merchantAccountId: string;
  publicKey: string;
  cardIntegrationId: string | null;
  walletIntegrationId: string | null;
  paymentWindowMinutes: number;
  enabled: boolean;
  lastTestedAt: Date | null;
  lastTestOk: boolean | null;
  connectedAt: Date;
};

export const PAYMENT_WINDOW_MIN = 10;
export const PAYMENT_WINDOW_MAX = 120;
const INTEGRATION_ID_RE = /^\d{1,20}$/;
const MAX_SECRET_LEN = 512;

function cleanSecret(v: string | undefined | null, field: string): string {
  const s = (v ?? "").trim();
  if (!s || s.length > MAX_SECRET_LEN || /\s/.test(s)) throw new GatewayConfigInvalidError(field);
  return s;
}

function cleanIntegrationId(v: string | undefined | null): string | null {
  const s = (v ?? "").trim();
  if (!s) return null;
  if (!INTEGRATION_ID_RE.test(s)) throw new GatewayConfigInvalidError("integrationIds");
  return s;
}

function checkWindow(minutes: number): number {
  if (!Number.isInteger(minutes) || minutes < PAYMENT_WINDOW_MIN || minutes > PAYMENT_WINDOW_MAX) throw new GatewayConfigInvalidError("window");
  return minutes;
}

function isAccountTaken(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; constraint?: unknown; cause?: { code?: unknown; constraint?: unknown } };
  return (e.code ?? e.cause?.code) === "23505" && (e.constraint ?? e.cause?.constraint) === "payment_gateway_accounts_provider_account";
}

function connectionOf(cfg: PaymentGatewayConfig): GatewayConnection {
  return {
    provider: cfg.provider as GatewayProvider,
    secrets: openCredentials(cfg.tenantId, cfg.provider, cfg.credentialsCiphertext),
    publicKey: cfg.publicKey,
    merchantAccountId: cfg.merchantAccountId,
    integrationIds: {
      ...(cfg.cardIntegrationId ? { card: cfg.cardIntegrationId } : {}),
      ...(cfg.walletIntegrationId ? { wallet: cfg.walletIntegrationId } : {}),
    },
  };
}

function summaryOf(cfg: PaymentGatewayConfig): GatewaySummary {
  return {
    provider: cfg.provider as GatewayProvider,
    mode: cfg.mode as GatewayMode,
    merchantAccountId: cfg.merchantAccountId,
    publicKey: cfg.publicKey,
    cardIntegrationId: cfg.cardIntegrationId,
    walletIntegrationId: cfg.walletIntegrationId,
    paymentWindowMinutes: cfg.paymentWindowMinutes,
    enabled: cfg.enabled,
    lastTestedAt: cfg.lastTestedAt,
    lastTestOk: cfg.lastTestOk,
    connectedAt: cfg.createdAt,
  };
}

async function readConfig(tenantId: string): Promise<PaymentGatewayConfig | null> {
  const [cfg] = await withTenant(tenantId, (tx) => tx.select().from(paymentGatewayConfigs).limit(1));
  return cfg ?? null;
}

/**
 * Verifies the keys against the gateway BEFORE anything is stored, learns the
 * merchant account id from the gateway's own answer (never from the form),
 * refuses an account another tenant already holds, then seals and saves.
 */
export async function connectGateway(actor: GatewayActor, input: ConnectGatewayInput): Promise<GatewaySummary> {
  if (input.mode !== "test" && input.mode !== "live") throw new GatewayConfigInvalidError("mode");
  const secrets = {
    secretKey: cleanSecret(input.secretKey, "secretKey"),
    apiKey: cleanSecret(input.apiKey, "apiKey"),
    hmacSecret: cleanSecret(input.hmacSecret, "hmacSecret"),
  };
  const publicKey = cleanSecret(input.publicKey, "publicKey");
  const cardIntegrationId = cleanIntegrationId(input.cardIntegrationId);
  const walletIntegrationId = cleanIntegrationId(input.walletIntegrationId);
  if (!cardIntegrationId && !walletIntegrationId) throw new GatewayConfigInvalidError("integrationIds");
  const paymentWindowMinutes = checkWindow(input.paymentWindowMinutes ?? 30);
  if (!credentialsKeyConfigured()) throw new GatewayConfigInvalidError("encryption");

  const gateway = buildGateway({
    provider: input.provider, secrets, publicKey,
    integrationIds: { ...(cardIntegrationId ? { card: cardIntegrationId } : {}), ...(walletIntegrationId ? { wallet: walletIntegrationId } : {}) },
  });
  const test = await gateway.testConnection();
  if (!test.ok) throw new GatewayConnectionTestError(test.reason);
  const merchantAccountId = test.merchantAccountId;

  const sealed = sealCredentials(actor.tenantId, input.provider, secrets);
  const now = new Date();

  let saved: PaymentGatewayConfig;
  try {
    saved = await withTenant(actor.tenantId, async (tx) => {
      // Control-plane routing: one tenant per gateway account (see the table's JSDoc).
      const [held] = await tx.select({ tenantId: paymentGatewayAccounts.tenantId }).from(paymentGatewayAccounts)
        .where(and(
          eq(paymentGatewayAccounts.provider, input.provider), eq(paymentGatewayAccounts.merchantAccountId, merchantAccountId),
          ne(paymentGatewayAccounts.tenantId, actor.tenantId), isNull(paymentGatewayAccounts.disconnectedAt),
        ))
        .limit(1);
      if (held) throw new GatewayAccountInUseError();
      // This tenant's previous routing (connected or not), and a row left by
      // another tenant's earlier disconnect of THIS account, both give way.
      await tx.delete(paymentGatewayAccounts)
        .where(and(eq(paymentGatewayAccounts.provider, input.provider), or(
          eq(paymentGatewayAccounts.tenantId, actor.tenantId),
          and(eq(paymentGatewayAccounts.merchantAccountId, merchantAccountId), isNotNull(paymentGatewayAccounts.disconnectedAt)),
        )));
      await tx.insert(paymentGatewayAccounts).values({ provider: input.provider, merchantAccountId, tenantId: actor.tenantId });

      const values = {
        mode: input.mode, merchantAccountId, publicKey, cardIntegrationId, walletIntegrationId,
        credentialsCiphertext: sealed, enabled: true, paymentWindowMinutes,
        lastTestedAt: now, lastTestOk: true, connectedByUserId: actor.userId, updatedAt: now,
      };
      const [row] = await tx.insert(paymentGatewayConfigs)
        .values({ tenantId: actor.tenantId, provider: input.provider, ...values })
        .onConflictDoUpdate({ target: [paymentGatewayConfigs.tenantId, paymentGatewayConfigs.provider], set: values })
        .returning();

      await recordAuditEvent(
        { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
        {
          action: "payment_gateway.connected", entityType: "payment_gateway", entityId: row.id,
          summary: `Connected ${input.provider} (${input.mode}) account ${merchantAccountId}`,
          // Identity and settings only. NEVER a key, the public key included —
          // the chain is read by more people than the settings page is.
          metadata: { provider: input.provider, mode: input.mode, merchantAccountId, cardIntegrationId, walletIntegrationId, paymentWindowMinutes },
          actorType: "user",
        },
        tx,
      );
      return row;
    });
  } catch (e) {
    // #49 review: two stores connecting the same account at once both pass the
    // "held" read; the loser hits the unique index — that is "in use", not a 500.
    if (isAccountTaken(e)) throw new GatewayAccountInUseError();
    throw e;
  }
  return summaryOf(saved);
}

/** Re-runs the connection test with the STORED keys and records the result. */
export async function testGatewayConnection(actor: GatewayActor): Promise<{ ok: boolean; reason?: string }> {
  const cfg = await readConfig(actor.tenantId);
  if (!cfg) throw new GatewayNotConnectedError();
  let result: { ok: boolean; reason?: string };
  try {
    const test = await buildGateway(connectionOf(cfg)).testConnection();
    result = !test.ok ? { ok: false, reason: test.reason }
      // The keys now answer for a DIFFERENT account than webhooks are routed by.
      : test.merchantAccountId !== cfg.merchantAccountId ? { ok: false, reason: "account_changed" }
      : { ok: true };
  } catch {
    result = { ok: false, reason: "credentials_unreadable" };
  }
  await withTenant(actor.tenantId, async (tx) => {
    await tx.update(paymentGatewayConfigs)
      .set({ lastTestedAt: new Date(), lastTestOk: result.ok, updatedAt: new Date() })
      .where(eq(paymentGatewayConfigs.id, cfg.id));
    await recordAuditEvent(
      { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: "payment_gateway.tested", entityType: "payment_gateway", entityId: cfg.id,
        summary: `Tested ${cfg.provider} connection: ${result.ok ? "ok" : result.reason}`,
        metadata: { provider: cfg.provider, ok: result.ok, reason: result.reason ?? null },
        actorType: "user",
      },
      tx,
    );
  });
  return result;
}

/**
 * Removes the connection: the sealed keys are deleted (not just disabled) and
 * webhook routing stops. Card/wallet disappear from checkout immediately;
 * an order already waiting for payment simply expires.
 */
export async function disconnectGateway(actor: GatewayActor): Promise<void> {
  await withTenant(actor.tenantId, async (tx) => {
    const [cfg] = await tx.select().from(paymentGatewayConfigs).limit(1);
    if (!cfg) throw new GatewayNotConnectedError();
    // #49 review: the routing row stays, marked disconnected, so a callback for
    // a payment already in progress still reaches this tenant — stored and
    // alerted, never applied (the keys are gone, so nothing can verify it).
    await tx.update(paymentGatewayAccounts).set({ disconnectedAt: new Date() })
      .where(and(eq(paymentGatewayAccounts.tenantId, actor.tenantId), eq(paymentGatewayAccounts.provider, cfg.provider)));
    await tx.delete(paymentGatewayConfigs).where(eq(paymentGatewayConfigs.id, cfg.id));
    await recordAuditEvent(
      { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: "payment_gateway.disconnected", entityType: "payment_gateway", entityId: cfg.id,
        summary: `Disconnected ${cfg.provider} account ${cfg.merchantAccountId}`,
        metadata: { provider: cfg.provider, mode: cfg.mode, merchantAccountId: cfg.merchantAccountId },
        actorType: "user",
      },
      tx,
    );
  });
}

export async function setPaymentWindow(actor: GatewayActor, minutes: number): Promise<void> {
  const value = checkWindow(minutes);
  await withTenant(actor.tenantId, async (tx) => {
    const [cfg] = await tx.select().from(paymentGatewayConfigs).limit(1);
    if (!cfg) throw new GatewayNotConnectedError();
    await tx.update(paymentGatewayConfigs).set({ paymentWindowMinutes: value, updatedAt: new Date() }).where(eq(paymentGatewayConfigs.id, cfg.id));
    await recordAuditEvent(
      { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: "payment_gateway.window_changed", entityType: "payment_gateway", entityId: cfg.id,
        summary: `Payment window ${cfg.paymentWindowMinutes} → ${value} minutes`,
        metadata: { before: cfg.paymentWindowMinutes, after: value },
        actorType: "user",
      },
      tx,
    );
  });
}

/** What the settings page may show. Has no secret field to leak. */
export async function getGatewaySummary(tenantId: string): Promise<GatewaySummary | null> {
  const cfg = await readConfig(tenantId);
  return cfg ? summaryOf(cfg) : null;
}

/**
 * The methods checkout may offer. Empty — so the storefront is exactly what it
 * was — when nothing is connected, the connection is disabled, or the platform
 * cannot decrypt credentials at all.
 */
export async function getCheckoutGatewayMethods(tenantId: string, opts: { preview?: boolean } = {}): Promise<GatewayMethod[]> {
  const cfg = await readConfig(tenantId);
  if (!cfg || !cfg.enabled || !credentialsKeyConfigured()) return [];
  // #49 review: a test-mode gateway is never offered to shoppers — a test
  // payment would buy real goods. Only the owner's preview (`./preview`) sees it.
  if (cfg.mode !== "live" && !opts.preview) return [];
  return [...(cfg.cardIntegrationId ? ["card" as const] : []), ...(cfg.walletIntegrationId ? ["wallet" as const] : [])];
}

/** What `placeOrder` needs to accept a card/wallet order: the methods on offer and how long the shopper has to pay. */
export async function getGatewayCheckoutTerms(tenantId: string, opts: { preview?: boolean } = {}): Promise<{ methods: GatewayMethod[]; windowMinutes: number }> {
  const cfg = await readConfig(tenantId);
  if (!cfg || !cfg.enabled || !credentialsKeyConfigured()) return { methods: [], windowMinutes: 0 };
  if (cfg.mode !== "live" && !opts.preview) return { methods: [], windowMinutes: 0 };
  return {
    methods: [...(cfg.cardIntegrationId ? ["card" as const] : []), ...(cfg.walletIntegrationId ? ["wallet" as const] : [])],
    windowMinutes: cfg.paymentWindowMinutes,
  };
}

/** Internal: the tenant's live connection, decrypted. Null when none is connected/enabled. */
export async function loadTenantGateway(tenantId: string): Promise<{ config: PaymentGatewayConfig; gateway: PaymentGateway } | null> {
  const cfg = await readConfig(tenantId);
  if (!cfg || !cfg.enabled) return null;
  return { config: cfg, gateway: buildGateway(connectionOf(cfg)) };
}

/** Control-plane: which tenant a CONNECTED gateway account belongs to. Runs outside withTenant — the tenant is what it finds. */
export async function resolveGatewayTenant(provider: GatewayProvider, merchantAccountId: string): Promise<string | null> {
  const [row] = await db.select({ tenantId: paymentGatewayAccounts.tenantId }).from(paymentGatewayAccounts)
    .where(and(eq(paymentGatewayAccounts.provider, provider), eq(paymentGatewayAccounts.merchantAccountId, merchantAccountId), isNull(paymentGatewayAccounts.disconnectedAt)))
    .limit(1);
  return row?.tenantId ?? null;
}

/** Control-plane: the tenant that DISCONNECTED this account, if any — for callbacks of payments that were in progress. */
export async function resolveDisconnectedGatewayTenant(provider: GatewayProvider, merchantAccountId: string): Promise<string | null> {
  const [row] = await db.select({ tenantId: paymentGatewayAccounts.tenantId }).from(paymentGatewayAccounts)
    .where(and(eq(paymentGatewayAccounts.provider, provider), eq(paymentGatewayAccounts.merchantAccountId, merchantAccountId), isNotNull(paymentGatewayAccounts.disconnectedAt)))
    .limit(1);
  return row?.tenantId ?? null;
}

/**
 * #49 review: mints the owner's preview token for a TEST-mode connection (see
 * `./preview`) and audits it. Refused on a live connection — a live store is
 * previewed like any shopper sees it.
 */
export async function startPaymentPreview(actor: GatewayActor): Promise<string> {
  const cfg = await readConfig(actor.tenantId);
  if (!cfg || !cfg.enabled) throw new GatewayNotConnectedError();
  if (cfg.mode === "live") throw new GatewayConfigInvalidError("previewLive");
  const token = mintPreviewToken(actor.tenantId, actor.userId);
  await withTenant(actor.tenantId, (tx) => recordAuditEvent(
    { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
    {
      action: "payment_gateway.preview_started", entityType: "payment_gateway", entityId: cfg.id,
      summary: `Owner preview of ${cfg.provider} test mode started (${PREVIEW_TTL_MS / 60_000} minutes)`,
      metadata: { provider: cfg.provider, mode: cfg.mode, minutes: PREVIEW_TTL_MS / 60_000 },
      actorType: "user",
    },
    tx,
  ));
  return token;
}
