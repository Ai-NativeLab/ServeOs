import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { checkQuota, requireFeature } from "@/server/entitlements";
import { whatsappAccounts, type WhatsappAccount } from "./schema";
import { CloudApiProvider } from "./cloud-api-provider";
import { storeAccountToken, deleteAccountToken, tokenEncryptionConfigured } from "./secrets";
import { WhatsappNumberAlreadyLinkedError, WhatsappNotConfiguredError } from "./errors";
import type { WhatsAppProvider } from "./provider";

export { WhatsappNumberAlreadyLinkedError } from "./errors";

function auditCtx(tenantId: string, audit: AuditActorInput) {
  return { tenantId, actorUserId: audit.actorUserId ?? null, fingerprint: audit.fingerprint };
}

function isUniqueViolation(e: unknown): boolean {
  const code = (e as { code?: string; cause?: { code?: string } } | null);
  return code?.code === "23505" || code?.cause?.code === "23505";
}

/**
 * Connects a WhatsApp number to a tenant from an Embedded Signup `code`.
 *
 * The plan is checked BEFORE the code is exchanged — the whatsapp feature, then
 * the number quota — so a tenant that may not connect never spends a signup.
 * The number's identifiers then come from the provider's server-to-server
 * exchange, never from the caller.
 */
export async function linkAccount(
  tenantId: string,
  input: { code: string },
  audit: AuditActorInput,
  provider: Pick<WhatsAppProvider, "exchangeCode"> = new CloudApiProvider(),
): Promise<WhatsappAccount> {
  await requireFeature(tenantId, "whatsapp");

  const existing = await withTenant(tenantId, (tx) =>
    tx.select().from(whatsappAccounts)
      .where(and(eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.status, "active"))));
  await checkQuota(tenantId, "whatsapp_numbers", existing.length);

  // Identifiers come from Meta, never from the caller.
  const meta = await provider.exchangeCode(input.code);

  // A token we are handed must be encryptable, or it would have nowhere safe
  // to live. (The dashboard checks this before it ever starts a signup.)
  if (meta.accessToken && !tokenEncryptionConfigured()) throw new WhatsappNotConfiguredError();
  if (!meta.accessToken && !meta.tokenRef) throw new Error("WhatsApp exchange returned neither a token nor a token reference");

  // Control-plane read: an active number belongs to exactly one tenant. The
  // partial unique index is the real guard; this turns the common case into a
  // message a merchant can act on instead of a constraint error.
  const [taken] = await db.select({ tenantId: whatsappAccounts.tenantId }).from(whatsappAccounts)
    .where(and(eq(whatsappAccounts.phoneNumberId, meta.phoneNumberId), eq(whatsappAccounts.status, "active")))
    .limit(1);
  if (taken) throw new WhatsappNumberAlreadyLinkedError(taken.tenantId === tenantId);

  const id = randomUUID();
  try {
    return await withTenant(tenantId, async (tx) => {
      const [account] = await tx.insert(whatsappAccounts).values({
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
        entityId: account.id,
        summary: `Linked WhatsApp number ${meta.displayPhoneNumber}`,
        metadata: { wabaId: meta.wabaId, phoneNumberId: meta.phoneNumberId },
      }, tx);

      return account;
    });
  } catch (e) {
    // Lost a race for the same number against another link.
    if (isUniqueViolation(e)) throw new WhatsappNumberAlreadyLinkedError(false);
    throw e;
  }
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
      .set({ status: "disconnected", disconnectedAt: new Date() })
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
