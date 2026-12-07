import { eq } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { getTenantById } from "@/server/tenancy";
import {
  resolveCheckoutFields, normalizeFieldConfig, isCheckoutFieldKey, CheckoutFieldConfigError,
  type CheckoutFieldConfigInput, type ResolvedCheckoutField, type CheckoutFieldKey,
} from "@/lib/checkout-fields";
import { checkoutFields } from "./schema";

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

async function countryOf(tenantId: string): Promise<string> {
  return (await getTenantById(tenantId))?.country ?? "EG";
}

async function resolvedTx(tx: Tx, country: string): Promise<ResolvedCheckoutField[]> {
  return resolveCheckoutFields(await tx.select().from(checkoutFields), country);
}

/** The store's checkout fields, every one (active or not), in render order. */
export async function getCheckoutFields(tenantId: string): Promise<ResolvedCheckoutField[]> {
  return getCheckoutFieldsForCountry(tenantId, await countryOf(tenantId));
}

/** The same, for a caller that already holds the tenant (the order route, the checkout page). */
export async function getCheckoutFieldsForCountry(tenantId: string, country: string): Promise<ResolvedCheckoutField[]> {
  return withTenant(tenantId, (tx) => resolvedTx(tx, country));
}

/** Writes one field's settings, keeping its position. Audited. */
export async function saveCheckoutField(
  tenantId: string, input: CheckoutFieldConfigInput, audit?: AuditActorInput,
): Promise<void> {
  const country = await countryOf(tenantId);
  const cfg = normalizeFieldConfig(input, country);
  await withTenant(tenantId, async (tx) => {
    const current = (await resolvedTx(tx, country)).find((f) => f.key === cfg.key);
    const position = current?.position ?? 0;
    const [row] = await tx.insert(checkoutFields)
      .values({ tenantId, ...cfg, position })
      .onConflictDoUpdate({
        target: [checkoutFields.tenantId, checkoutFields.key],
        set: { ...cfg, updatedAt: new Date() },
      })
      .returning({ id: checkoutFields.id });
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "checkout_config.updated", entityType: "checkout_field", entityId: row.id,
      summary: `Checkout field "${cfg.key}" updated`,
      metadata: {
        key: cfg.key, active: cfg.active, required: cfg.required, labelEn: cfg.labelEn, labelAr: cfg.labelAr,
        receiptEmail: cfg.receiptEmail, roleKey: audit?.roleKey ?? null,
      },
      actorType: audit?.actorType,
    }, tx);
  });
}

/**
 * Swaps a field with its neighbour in the full list (inactive fields included,
 * so switching one on later lands it where the merchant left it). Every
 * field's position is rewritten as 1..n. A move past either end is a no-op.
 */
export async function moveCheckoutField(
  tenantId: string, key: CheckoutFieldKey | string, direction: "up" | "down", audit?: AuditActorInput,
): Promise<void> {
  if (!isCheckoutFieldKey(key)) throw new CheckoutFieldConfigError("Unknown checkout field");
  const country = await countryOf(tenantId);
  await withTenant(tenantId, async (tx) => {
    const fields = await resolvedTx(tx, country);
    const i = fields.findIndex((f) => f.key === key);
    const j = direction === "up" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= fields.length) return;
    [fields[i], fields[j]] = [fields[j], fields[i]];
    let movedId = "";
    for (const [n, f] of fields.entries()) {
      const { key: k, labelEn, labelAr, placeholderEn, placeholderAr, required, active } = f;
      const receiptEmail = f.receiptEmail === true;
      const [row] = await tx.insert(checkoutFields)
        .values({ tenantId, key: k, labelEn, labelAr, placeholderEn, placeholderAr, required, active, receiptEmail, position: n + 1 })
        .onConflictDoUpdate({ target: [checkoutFields.tenantId, checkoutFields.key], set: { position: n + 1, updatedAt: new Date() } })
        .returning({ id: checkoutFields.id });
      if (k === key) movedId = row.id;
    }
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "checkout_config.reordered", entityType: "checkout_field", entityId: movedId,
      summary: `Checkout field "${key}" moved ${direction}`,
      metadata: { key, direction, order: fields.map((f) => f.key), roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
  });
}

/** Unused rows are harmless; exported for tests and the settings page. */
export async function listCheckoutFieldRows(tenantId: string) {
  return withTenant(tenantId, (tx) => tx.select().from(checkoutFields).where(eq(checkoutFields.tenantId, tenantId)));
}
