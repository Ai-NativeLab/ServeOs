import { and, desc, eq } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { isValidCustomerPhone, normalizePhone, phoneKey } from "@/lib/phone";
import { getTenantById } from "@/server/tenancy";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { blockedPhones, type BlockedPhone } from "./schema";
import { OrderNotAcceptedError, OrderProtectionConfigError } from "./errors";

/**
 * The store's phone blocklist (G6, #236, spec §3). Keyed by `phoneKey`, so a
 * number is blocked however a shopper types it. The audit trail names the
 * row and the last four digits — never the whole number.
 */

export const BLOCK_NOTE_MAX = 200;

const last4 = (key: string) => key.slice(-4);

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

/**
 * Whether a number can be blocked (review fix). A number written with its own
 * country code ("+…" or "00…") is judged by THAT country — a WhatsApp order
 * from a Saudi or UK number at an Egyptian store carries the shopper's
 * Meta-verified number, and blocking it from the order page must work. Egypt
 * and Saudi Arabia get their mobile rules; any other country an E.164 shape.
 * A number typed without a country code is the store's country's.
 */
export function isBlockableNumber(raw: string, storeCountry: string): boolean {
  const n = normalizePhone(raw);
  const international = n.startsWith("+") ? n.slice(1) : n.startsWith("00") ? n.slice(2) : null;
  if (international === null) return isValidCustomerPhone(raw, storeCountry);
  if (international.startsWith("20")) return isValidCustomerPhone(`+${international}`, "EG");
  if (international.startsWith("966")) return isValidCustomerPhone(`+${international}`, "SA");
  return /^[1-9]\d{7,14}$/.test(international);
}

/** Blocks a number for this store. Blocking an already-blocked number returns its row unchanged. */
export async function blockPhone(
  tenantId: string, input: { phone: string; note?: string | null }, audit: AuditActorInput,
): Promise<BlockedPhone> {
  const country = (await getTenantById(tenantId))?.country ?? "EG";
  if (!isBlockableNumber(input.phone ?? "", country)) throw new OrderProtectionConfigError("Enter a valid mobile number");
  const note = input.note?.trim() || null;
  if (note && note.length > BLOCK_NOTE_MAX) throw new OrderProtectionConfigError(`Keep the note under ${BLOCK_NOTE_MAX} characters`);
  const phone = normalizePhone(input.phone);
  const key = phoneKey(phone);
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.insert(blockedPhones)
      .values({ tenantId, phoneKey: key, phone, note, blockedByUserId: audit.actorUserId ?? null })
      .onConflictDoNothing({ target: [blockedPhones.tenantId, blockedPhones.phoneKey] })
      .returning();
    if (!row) {
      const [existing] = await tx.select().from(blockedPhones).where(eq(blockedPhones.phoneKey, key)).limit(1);
      return existing;
    }
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "risk.phone_blocked", entityType: "blocked_phone", entityId: row.id,
      summary: `Blocked the number ending ${last4(key)}`,
      metadata: { last4: last4(key), withNote: note !== null, roleKey: audit.roleKey ?? null },
      actorType: audit.actorType,
    }, tx);
    return row;
  });
}

/** Removes a number from the blocklist. */
export async function unblockPhone(tenantId: string, id: string, audit: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx.delete(blockedPhones).where(eq(blockedPhones.id, id)).returning();
    if (!row) throw new OrderProtectionConfigError("That number is not blocked");
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "risk.phone_unblocked", entityType: "blocked_phone", entityId: row.id,
      summary: `Unblocked the number ending ${last4(row.phoneKey)}`,
      metadata: { last4: last4(row.phoneKey), roleKey: audit.roleKey ?? null },
      actorType: audit.actorType,
    }, tx);
  });
}

export async function listBlockedPhones(tenantId: string): Promise<BlockedPhone[]> {
  return withTenant(tenantId, (tx) => tx.select().from(blockedPhones).orderBy(desc(blockedPhones.createdAt)));
}

/** The blocklist row for this number, if any. */
export async function findBlockedPhone(tenantId: string, phone: string): Promise<BlockedPhone | null> {
  const key = phoneKey(phone);
  if (!key) return null;
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(blockedPhones).where(and(eq(blockedPhones.tenantId, tenantId), eq(blockedPhones.phoneKey, key))).limit(1));
  return row ?? null;
}

/**
 * Refuses a shopper's order from a blocked number (spec §3), on the order's
 * own transaction. `placeOrder` calls it only AFTER the cart, prices, stock,
 * area and minimum are validated (review fix): a junk order gets the same
 * validation error whether or not its number is blocked, so the refusal never
 * tells a stranger which numbers a store blocks.
 */
export async function assertPhoneNotBlocked(tx: Tx, phone: string): Promise<void> {
  const key = phoneKey(phone);
  if (!key) return;
  const [row] = await tx.select({ id: blockedPhones.id }).from(blockedPhones).where(eq(blockedPhones.phoneKey, key)).limit(1);
  if (row) throw new OrderNotAcceptedError("blocked_phone");
}

export async function isPhoneBlocked(tenantId: string, phone: string): Promise<boolean> {
  return (await findBlockedPhone(tenantId, phone)) !== null;
}
