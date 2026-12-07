import { and, asc, eq, ne, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { getTenantById } from "@/server/tenancy";
import { getCapabilities, selectStorefrontTemplate, type VerticalId } from "@/server/verticals";
import { money } from "@/server/ordering/service";
import { shippingZones, type ShippingZone } from "./schema";
import { areaKey } from "./areas";
import { InvalidShippingZoneError, ShippingAreaOverlapError, ShippingNotAvailableError, ShippingZoneNotFoundError } from "./errors";

export type ShippingZoneInput = {
  nameEn: string;
  nameAr: string;
  areas: string[];
  /** Numeric strings from a form, or numbers. */
  fee: string | number;
  /** Blank / null = never free. */
  freeShippingThreshold?: string | number | null;
  etaMinDays: number;
  etaMaxDays: number;
  isActive?: boolean;
  sortOrder?: number;
};
export type ShippingZonePatch = Partial<ShippingZoneInput>;

/** The longest estimate a zone may promise. Past two months it is not an estimate. */
export const MAX_ETA_DAYS = 60;

export async function shippingEnabled(tenantId: string): Promise<boolean> {
  const tenant = await getTenantById(tenantId);
  return Boolean(tenant) && getCapabilities(selectStorefrontTemplate(tenant!.vertical as VerticalId)).shipping;
}

async function requireShipping(tenantId: string): Promise<void> {
  if (!(await shippingEnabled(tenantId))) throw new ShippingNotAvailableError();
}

function parseAmount(raw: string | number, field: string): string {
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (String(raw).trim() === "" || !Number.isFinite(n)) throw new InvalidShippingZoneError(`${field} must be a number`);
  if (n < 0) throw new InvalidShippingZoneError(`${field} cannot be negative`);
  return money(n);
}

type ZoneRow = Omit<typeof shippingZones.$inferInsert, "tenantId" | "id">;

/** Validates and normalises a complete zone. Throws InvalidShippingZoneError. */
function normalise(input: ShippingZoneInput): ZoneRow {
  const nameEn = input.nameEn?.trim() ?? "";
  const nameAr = input.nameAr?.trim() ?? "";
  if (!nameEn) throw new InvalidShippingZoneError("English name is required");
  if (!nameAr) throw new InvalidShippingZoneError("Arabic name is required");
  if (nameEn.length > 80 || nameAr.length > 80) throw new InvalidShippingZoneError("name is too long");

  const seen = new Set<string>();
  const areas: string[] = [];
  for (const raw of input.areas ?? []) {
    const area = raw.trim().replace(/\s+/g, " ");
    if (!area || seen.has(areaKey(area))) continue;
    if (area.length > 80) throw new InvalidShippingZoneError("area name is too long");
    seen.add(areaKey(area));
    areas.push(area);
  }
  if (areas.length === 0) throw new InvalidShippingZoneError("add at least one governorate or area");

  const { etaMinDays: min, etaMaxDays: max } = input;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > MAX_ETA_DAYS || min > max) {
    throw new InvalidShippingZoneError(`delivery estimate must be whole days, 1 to ${MAX_ETA_DAYS}, minimum not above maximum`);
  }

  const threshold = input.freeShippingThreshold;
  return {
    nameEn, nameAr, areas,
    fee: parseAmount(input.fee, "fee"),
    freeShippingThreshold: threshold === null || threshold === undefined || String(threshold).trim() === ""
      ? null
      : parseAmount(threshold, "free-shipping threshold"),
    etaMinDays: min, etaMaxDays: max,
    isActive: input.isActive ?? true,
    sortOrder: input.sortOrder ?? 0,
  };
}

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

/**
 * Serialises zone writes per tenant, so two saves cannot both pass the overlap
 * check before either commits. A transaction-scoped advisory lock taken before
 * the check, inside the same transaction as the write. Its own key — NOT
 * hashtext(tenantId), which placeOrder and the audit chain own; this lock is
 * always taken before that one (the audit event comes after), never after.
 */
async function lockTenantZones(tx: Tx, tenantId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`shipping_zones:${tenantId}`})::bigint)`);
}

/** An address must resolve to one fee: no area may sit in two ACTIVE zones. */
async function assertNoOverlap(tx: Tx, tenantId: string, zone: ZoneRow, exceptId: string | null): Promise<void> {
  if (!zone.isActive) return;
  const others = await tx.select({ areas: shippingZones.areas }).from(shippingZones).where(and(
    eq(shippingZones.tenantId, tenantId),
    eq(shippingZones.isActive, true),
    ...(exceptId ? [ne(shippingZones.id, exceptId)] : []),
  ));
  const taken = new Set(others.flatMap((o) => o.areas.map(areaKey)));
  const clash = (zone.areas ?? []).find((a) => taken.has(areaKey(a)));
  if (clash) throw new ShippingAreaOverlapError(clash);
}

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

/** Every zone, active or not, for the dashboard. */
export async function listShippingZones(tenantId: string): Promise<ShippingZone[]> {
  return withTenant(tenantId, (tx) =>
    tx.select().from(shippingZones).where(eq(shippingZones.tenantId, tenantId))
      .orderBy(asc(shippingZones.sortOrder), asc(shippingZones.createdAt)),
  );
}

/**
 * The zones a shopper can ship to. Empty when the vertical does not ship, so
 * a stray row on a restaurant is never offered — checkout offers shipping
 * exactly when this is non-empty.
 */
export async function listActiveShippingZones(tenantId: string): Promise<ShippingZone[]> {
  if (!(await shippingEnabled(tenantId))) return [];
  return (await listShippingZones(tenantId)).filter((z) => z.isActive);
}

export async function createShippingZone(tenantId: string, input: ShippingZoneInput, audit?: AuditActorInput): Promise<ShippingZone> {
  await requireShipping(tenantId);
  const zone = normalise(input);
  return withTenant(tenantId, async (tx) => {
    await lockTenantZones(tx, tenantId);
    await assertNoOverlap(tx, tenantId, zone, null);
    const [row] = await tx.insert(shippingZones).values({ ...zone, tenantId }).returning();
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "shipping.zone.created", entityType: "shipping_zone", entityId: row.id,
      summary: `Shipping zone "${row.nameEn}" created`,
      metadata: { roleKey: audit?.roleKey ?? null, areas: row.areas, fee: row.fee }, actorType: audit?.actorType,
    }, tx);
    return row;
  });
}

export async function updateShippingZone(tenantId: string, zoneId: string, patch: ShippingZonePatch, audit?: AuditActorInput): Promise<ShippingZone> {
  await requireShipping(tenantId);
  return withTenant(tenantId, async (tx) => {
    await lockTenantZones(tx, tenantId);
    const [current] = await tx.select().from(shippingZones)
      .where(and(eq(shippingZones.id, zoneId), eq(shippingZones.tenantId, tenantId))).limit(1);
    if (!current) throw new ShippingZoneNotFoundError();
    // Validate the zone as it WILL be, so a patch cannot leave it half-valid.
    const zone = normalise({
      nameEn: current.nameEn, nameAr: current.nameAr, areas: current.areas, fee: current.fee,
      freeShippingThreshold: current.freeShippingThreshold, etaMinDays: current.etaMinDays,
      etaMaxDays: current.etaMaxDays, isActive: current.isActive, sortOrder: current.sortOrder,
      ...patch,
    });
    await assertNoOverlap(tx, tenantId, zone, zoneId);
    const [row] = await tx.update(shippingZones).set({ ...zone, updatedAt: new Date() })
      .where(and(eq(shippingZones.id, zoneId), eq(shippingZones.tenantId, tenantId))).returning();
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "shipping.zone.updated", entityType: "shipping_zone", entityId: zoneId,
      summary: `Shipping zone "${row.nameEn}" updated`,
      metadata: { roleKey: audit?.roleKey ?? null, changed: Object.keys(patch) }, actorType: audit?.actorType,
    }, tx);
    return row;
  });
}

export async function deleteShippingZone(tenantId: string, zoneId: string, audit?: AuditActorInput): Promise<void> {
  await requireShipping(tenantId);
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx.delete(shippingZones)
      .where(and(eq(shippingZones.id, zoneId), eq(shippingZones.tenantId, tenantId)))
      .returning({ id: shippingZones.id, nameEn: shippingZones.nameEn });
    if (!row) throw new ShippingZoneNotFoundError();
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "shipping.zone.deleted", entityType: "shipping_zone", entityId: zoneId,
      summary: `Shipping zone "${row.nameEn}" deleted`,
      metadata: { roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
  });
}
