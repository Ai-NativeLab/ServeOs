import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import type { db } from "@/db/client";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { authorize } from "@/server/rbac/authorize";
import type { RoleKey } from "@/server/rbac/permissions";
import { messagingSettings } from "./schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type MessagingSettings = {
  orderEmailsEnabled: boolean;
  marketingEnabled: boolean;
  quietStartHour: number;
  quietEndHour: number;
  frequencyCapPerWeek: number;
};

/** What a store that never opened the Marketing page has: everything off. */
export const DEFAULT_MESSAGING_SETTINGS: MessagingSettings = {
  orderEmailsEnabled: false,
  marketingEnabled: false,
  quietStartHour: 21,
  quietEndHour: 9,
  frequencyCapPerWeek: 2,
};

/** A dashboard user acting on the store's messaging. */
export type MessagingActor = { tenantId: string; userId: string; roleKeys: RoleKey[]; fingerprint: AuditFingerprint };

function pick(row: typeof messagingSettings.$inferSelect | undefined): MessagingSettings {
  if (!row) return { ...DEFAULT_MESSAGING_SETTINGS };
  return {
    orderEmailsEnabled: row.orderEmailsEnabled,
    marketingEnabled: row.marketingEnabled,
    quietStartHour: row.quietStartHour,
    quietEndHour: row.quietEndHour,
    frequencyCapPerWeek: row.frequencyCapPerWeek,
  };
}

/** Reads on the caller's tenant tx — for code that is already inside one. */
export async function readMessagingSettings(tx: Tx, tenantId: string): Promise<MessagingSettings> {
  const [row] = await tx.select().from(messagingSettings).where(eq(messagingSettings.tenantId, tenantId)).limit(1);
  return pick(row);
}

export async function getMessagingSettings(tenantId: string): Promise<MessagingSettings> {
  return withTenant(tenantId, (tx) => readMessagingSettings(tx, tenantId));
}

function assertHour(v: number | undefined, name: string) {
  if (v !== undefined && !(Number.isInteger(v) && v >= 0 && v <= 23)) throw new RangeError(`${name} must be an hour 0-23`);
}

/** Owner or manager (`marketing:manage`). Audited with before and after. */
export async function updateMessagingSettings(actor: MessagingActor, patch: Partial<MessagingSettings>): Promise<MessagingSettings> {
  authorize(actor.roleKeys, "marketing:manage");
  assertHour(patch.quietStartHour, "quietStartHour");
  assertHour(patch.quietEndHour, "quietEndHour");
  if (patch.frequencyCapPerWeek !== undefined
    && !(Number.isInteger(patch.frequencyCapPerWeek) && patch.frequencyCapPerWeek >= 1 && patch.frequencyCapPerWeek <= 7)) {
    throw new RangeError("frequencyCapPerWeek must be 1-7");
  }

  return withTenant(actor.tenantId, async (tx) => {
    const before = await readMessagingSettings(tx, actor.tenantId);
    const after: MessagingSettings = { ...before, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
    await tx.insert(messagingSettings)
      .values({ tenantId: actor.tenantId, ...after, updatedByUserId: actor.userId })
      .onConflictDoUpdate({
        target: messagingSettings.tenantId,
        set: { ...after, updatedAt: new Date(), updatedByUserId: actor.userId },
      });
    await recordAuditEvent(
      { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint },
      {
        action: "messaging.settings_updated", entityType: "messaging_settings", entityId: actor.tenantId,
        summary: "Customer messaging settings changed", metadata: { before, after }, actorType: "user",
      },
      tx,
    );
    return after;
  });
}
