import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { checkQuota, requireFeature } from "@/server/entitlements";
import { whatsappAccounts, type WhatsappAccount } from "./schema";
import { CloudApiProvider } from "./cloud-api-provider";
import { storeAccountToken, deleteAccountToken, tokenEncryptionConfigured } from "./secrets";
import { WhatsappNumberAlreadyLinkedError, WhatsappNotConfiguredError, WhatsappNumberSelectionError } from "./errors";
import { SignupSelectionError, type SignupSelection } from "./signup-selection";
import { syncTemplates } from "./templates";
import type { ExchangeResult, WhatsAppProvider } from "./provider";

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

export { WhatsappNumberAlreadyLinkedError } from "./errors";

function auditCtx(tenantId: string, audit: AuditActorInput) {
  return { tenantId, actorUserId: audit.actorUserId ?? null, fingerprint: audit.fingerprint };
}

function isUniqueViolation(e: unknown): boolean {
  const code = (e as { code?: string; cause?: { code?: string } } | null);
  return code?.code === "23505" || code?.cause?.code === "23505";
}

async function activeCount(tx: Tx, tenantId: string): Promise<number> {
  const rows = await tx.select({ id: whatsappAccounts.id }).from(whatsappAccounts)
    .where(and(eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.status, "active")));
  return rows.length;
}

/** Who actively holds each of these numbers right now (control-plane read). */
async function holdersOf(phoneNumberIds: string[]): Promise<Map<string, WhatsappAccount>> {
  const rows = await db.select().from(whatsappAccounts)
    .where(and(inArray(whatsappAccounts.phoneNumberId, phoneNumberIds), eq(whatsappAccounts.status, "active")));
  return new Map(rows.map((r) => [r.phoneNumberId, r]));
}

/**
 * Connects a WhatsApp number to a tenant from an Embedded Signup `code`.
 *
 * In order, and the order is the point:
 *   1. the plan — the whatsapp feature, then the number quota — BEFORE the code
 *      is exchanged, so a tenant that may not connect never spends a signup;
 *   2. the exchange, which only reads from Meta. `selection` (what the popup
 *      told the browser) chooses among what the token covers, nothing more;
 *   3. "is this number already connected?" BEFORE anything is changed on
 *      Meta's side, so another store's number is refused untouched;
 *   4. the webhook subscription;
 *   5. the insert, under a per-tenant lock with the quota re-counted inside it
 *      — two simultaneous links cannot both take the last slot.
 *
 * Linking a number this store ALREADY has is a reconnect: its token is
 * replaced and "needs reconnecting" is cleared; no second row, no quota.
 */
export async function linkAccount(
  tenantId: string,
  input: { code: string; selection?: SignupSelection },
  audit: AuditActorInput,
  provider: Pick<WhatsAppProvider, "exchangeCode" | "subscribeApp" | "listTemplates"> = new CloudApiProvider(),
): Promise<WhatsappAccount> {
  await requireFeature(tenantId, "whatsapp");

  // The early quota answer, so a store with no slot left does not spend a
  // signup. It is skipped when one of the store's numbers needs reconnecting:
  // that signup may be for a number it already holds, which takes no slot.
  // (The binding check is step 5.)
  const mine = await withTenant(tenantId, (tx) => tx.select().from(whatsappAccounts)
    .where(and(eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.status, "active"))));
  const mayBeReconnect = mine.some((a) => a.needsReconnectAt !== null);
  if (!mayBeReconnect) await checkQuota(tenantId, "whatsapp_numbers", mine.length);

  // Identifiers come from Meta, never from the caller.
  let meta: ExchangeResult;
  try {
    meta = await provider.exchangeCode(input.code, input.selection);
  } catch (e) {
    if (e instanceof SignupSelectionError) throw new WhatsappNumberSelectionError();
    throw e;
  }
  const holders = await holdersOf([meta.phoneNumberId, ...(meta.alternatives ?? []).map((a) => a.phoneNumberId)]);

  // The signup named the account but not the number: link the one that is not
  // connected yet, and refuse to guess between several.
  if (meta.alternatives && meta.alternatives.length > 0) {
    const candidates = [meta, ...meta.alternatives];
    const free = candidates.filter((c) => !holders.has(c.phoneNumberId));
    if (free.length > 1) throw new WhatsappNumberSelectionError();
    // None free means this is a reconnect: of this store's numbers on the
    // account, the one flagged as needing it.
    const pick = free[0] ?? candidates.find((c) => {
      const h = holders.get(c.phoneNumberId);
      return h?.tenantId === tenantId && h.needsReconnectAt !== null;
    });
    if (pick) meta = { ...meta, phoneNumberId: pick.phoneNumberId, displayPhoneNumber: pick.displayPhoneNumber };
  }

  // A token we are handed must be encryptable, or it would have nowhere safe
  // to live. (The dashboard checks this before it ever starts a signup.)
  if (meta.accessToken && !tokenEncryptionConfigured()) throw new WhatsappNotConfiguredError();
  if (!meta.accessToken && !meta.tokenRef) throw new Error("WhatsApp exchange returned neither a token nor a token reference");

  // An active number belongs to exactly one tenant. The partial unique index
  // is the real guard; this turns the common case into a message a merchant
  // can act on, and it runs before Meta is asked to change anything.
  const holder = holders.get(meta.phoneNumberId);
  if (holder && holder.tenantId !== tenantId) throw new WhatsappNumberAlreadyLinkedError(false);
  if (holder && !meta.accessToken) throw new WhatsappNumberAlreadyLinkedError(true);
  if (!holder) await checkQuota(tenantId, "whatsapp_numbers", mine.length);

  if (meta.accessToken) await provider.subscribeApp(meta.wabaId, meta.accessToken);

  const id = holder?.id ?? randomUUID();
  let account: WhatsappAccount;
  try {
    account = await withTenant(tenantId, async (tx) => {
      // Serialises this tenant's links. Deliberately NOT hashtext(tenantId):
      // the audit chain takes that one inside this transaction.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${tenantId}:whatsapp-link`})::bigint)`);

      if (holder) {
        const [row] = await tx.update(whatsappAccounts)
          .set({ wabaId: meta.wabaId, displayPhoneNumber: meta.displayPhoneNumber, tokenRef: `db://${id}`, needsReconnectAt: null })
          .where(and(eq(whatsappAccounts.id, id), eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.status, "active")))
          .returning();
        if (!row) throw new WhatsappNumberAlreadyLinkedError(false);
        await storeAccountToken(tx, { id, tenantId }, meta.accessToken!);
        await recordAuditEvent(auditCtx(tenantId, audit), {
          action: "whatsapp.account_relinked",
          entityType: "whatsapp_account",
          entityId: id,
          summary: `Reconnected WhatsApp number ${meta.displayPhoneNumber}`,
          metadata: { wabaId: meta.wabaId, phoneNumberId: meta.phoneNumberId },
        }, tx);
        return row;
      }

      // The binding quota check: counted under the lock, so a concurrent link
      // has either committed (and is counted) or is waiting behind this one.
      await checkQuota(tenantId, "whatsapp_numbers", await activeCount(tx, tenantId));

      const [row] = await tx.insert(whatsappAccounts).values({
        id,
        tenantId,
        wabaId: meta.wabaId,
        phoneNumberId: meta.phoneNumberId,
        displayPhoneNumber: meta.displayPhoneNumber,
        // Only ever a reference: the token itself goes to the RLS-protected
        // secrets table, encrypted (see secrets.ts).
        tokenRef: meta.accessToken ? `db://${id}` : meta.tokenRef!,
        status: "active",
      }).returning();

      if (meta.accessToken) await storeAccountToken(tx, { id, tenantId }, meta.accessToken);

      await recordAuditEvent(auditCtx(tenantId, audit), {
        action: "whatsapp.account_linked",
        entityType: "whatsapp_account",
        entityId: row.id,
        summary: `Linked WhatsApp number ${meta.displayPhoneNumber}`,
        metadata: { wabaId: meta.wabaId, phoneNumberId: meta.phoneNumberId },
      }, tx);

      return row;
    });
  } catch (e) {
    // Lost a race for the same number against another tenant's link.
    if (isUniqueViolation(e)) throw new WhatsappNumberAlreadyLinkedError(false);
    throw e;
  }

  // Templates Meta approved before this moment never produce a webhook for us.
  // Best effort: the number is connected either way, and the settings page can
  // refresh later. Only attempted when we hold a token to ask with.
  if (meta.accessToken) {
    try {
      await syncTemplates(account, provider);
    } catch (e) {
      console.error("whatsapp: template sync after linking failed", e instanceof Error ? e.message : e);
    }
  }
  return account;
}

/**
 * Disconnects a number: it stops routing inbound messages and sending status
 * updates immediately, its stored token is destroyed, and the plan's number
 * slot is freed. Only an ACTIVE account of THIS tenant is affected — anything
 * else is a no-op, so a repeated or cross-tenant request changes nothing.
 */
export async function unlinkAccount(tenantId: string, accountId: string, audit: AuditActorInput): Promise<void> {
  // The id arrives from a browser; a non-uuid would be a Postgres cast error.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId)) return;
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(whatsappAccounts)
      .set({ status: "disconnected", disconnectedAt: new Date(), isDefault: false })
      .where(and(
        eq(whatsappAccounts.id, accountId),
        eq(whatsappAccounts.tenantId, tenantId),
        eq(whatsappAccounts.status, "active"),
      ))
      .returning();
    if (!row) return;

    await deleteAccountToken(tx, accountId);

    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "whatsapp.account_unlinked",
      entityType: "whatsapp_account",
      entityId: accountId,
      summary: `Unlinked WhatsApp number ${row.displayPhoneNumber}`,
    }, tx);
  });
}

/**
 * Chooses which of the store's numbers PROACTIVE (template) messages leave
 * from. Replies inside a customer's 24-hour window are unaffected — those
 * always leave from the number the customer messaged. Only an ACTIVE number of
 * THIS tenant can be chosen; anything else changes nothing.
 */
export async function setDefaultAccount(tenantId: string, accountId: string, audit: AuditActorInput): Promise<void> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId)) return;
  await withTenant(tenantId, async (tx) => {
    const [target] = await tx.select().from(whatsappAccounts)
      .where(and(eq(whatsappAccounts.id, accountId), eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.status, "active")))
      .limit(1);
    if (!target || target.isDefault) return;

    // Clear first: a partial unique index allows one default per tenant.
    await tx.update(whatsappAccounts).set({ isDefault: false })
      .where(and(eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.isDefault, true)));
    await tx.update(whatsappAccounts).set({ isDefault: true }).where(eq(whatsappAccounts.id, accountId));

    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "whatsapp.default_number_changed",
      entityType: "whatsapp_account",
      entityId: accountId,
      summary: `${target.displayPhoneNumber} is now the default WhatsApp number`,
    }, tx);
  });
}
