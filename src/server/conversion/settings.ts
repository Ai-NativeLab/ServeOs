/**
 * The conversion tools' per-store settings (conversion spec §4–§6), kept in
 * `tenant_settings.data.conversion`. Every tool is OFF by default, so a store
 * that never opens these settings renders exactly what it did before.
 */
import { and, eq, isNull } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { tenantSettings } from "@/server/tenancy/schema";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { products } from "@/server/catalog/schema";
import { promotions } from "@/server/promotions/schema";
import { normalizeCouponCode } from "@/lib/promotion-rules";
import { isUuid } from "@/lib/uuid";
import { lookupCoupon } from "@/server/promotions/service";
import { getTenantById } from "@/server/tenancy";
import { ConversionSettingsError } from "./errors";

export type ConversionSettings = {
  /** §4: merchant-chosen related products always show once set; the
   *  "often bought together" fallback only when this is on. */
  crossSell: { oftenBoughtTogether: boolean };
  /** §4: a one-time offer on the order confirmation page. */
  postPurchase: { enabled: boolean; productId: string | null; couponCode: string | null };
  /** §5: shown once per session when the shopper is about to leave checkout. */
  exitOffer: { enabled: boolean; couponCode: string | null; messageEn: string; messageAr: string };
  /** §6: honest urgency — every element is driven by a real record. */
  urgency: {
    /** The low-stock badge at or below this stock; null = off. */
    lowStockThreshold: number | null;
    /** Show the count ("Only 3 left") rather than just "Low stock". Off by
     *  default: the page then never carries a stock figure. */
    lowStockShowCount: boolean;
    /** A countdown only where a real offer has a real end time. */
    countdown: boolean;
    /** "Recently ordered" from real completed orders, product and area only. */
    recentOrders: boolean;
    recentOrdersWindowHours: number;
  };
};

export const DEFAULT_CONVERSION_SETTINGS: ConversionSettings = {
  crossSell: { oftenBoughtTogether: false },
  postPurchase: { enabled: false, productId: null, couponCode: null },
  exitOffer: { enabled: false, couponCode: null, messageEn: "", messageAr: "" },
  urgency: { lowStockThreshold: null, lowStockShowCount: false, countdown: false, recentOrders: false, recentOrdersWindowHours: 48 },
};

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
type Stored = { conversion?: Partial<{ [K in keyof ConversionSettings]: Partial<ConversionSettings[K]> }> };

/** Stored values over the defaults, section by section (a partial or older
 *  shape never yields an undefined field). */
function merged(stored: Stored["conversion"]): ConversionSettings {
  return {
    crossSell: { ...DEFAULT_CONVERSION_SETTINGS.crossSell, ...(stored?.crossSell ?? {}) },
    postPurchase: { ...DEFAULT_CONVERSION_SETTINGS.postPurchase, ...(stored?.postPurchase ?? {}) },
    exitOffer: { ...DEFAULT_CONVERSION_SETTINGS.exitOffer, ...(stored?.exitOffer ?? {}) },
    urgency: { ...DEFAULT_CONVERSION_SETTINGS.urgency, ...(stored?.urgency ?? {}) },
  };
}

export async function getConversionSettings(tenantId: string): Promise<ConversionSettings> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select({ data: tenantSettings.data }).from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId)).limit(1),
  );
  return merged((row?.data as Stored | undefined)?.conversion);
}

const MESSAGE_MAX = 200;

/**
 * A coupon a setting names must be live and usable on the web right now, and
 * limited per customer: the exit and post-purchase offers hand their code to
 * shoppers, so a code with no per-customer limit would be a standing
 * discount for anyone who saw it once (review #237).
 */
async function assertWebCoupon(tx: Tx, raw: string | null): Promise<string | null> {
  if (raw === null || raw.trim() === "") return null;
  const code = normalizeCouponCode(raw);
  const [p] = await tx.select().from(promotions).where(and(eq(promotions.code, code), isNull(promotions.deletedAt))).limit(1);
  if (!p || p.status !== "active" || !p.channels.includes("web")) {
    throw new ConversionSettingsError("the coupon must be an active coupon for the online store");
  }
  if (p.endsAt && p.endsAt.getTime() <= Date.now()) throw new ConversionSettingsError("the coupon has already ended");
  if (p.perCustomerLimit === null || p.perCustomerLimit < 1) {
    throw new ConversionSettingsError("the coupon needs a per-customer limit");
  }
  return code;
}

/**
 * Whether an offer's coupon may be shown now (checked on every render, not
 * only on save): live for the web at this branch at this moment — not
 * paused, ended, used up or deleted — and still limited per customer.
 */
export async function isOfferCouponLive(tenantId: string, code: string, branchId: string, now = new Date()): Promise<boolean> {
  const tenant = await getTenantById(tenantId);
  if (!tenant) return false;
  const found = await lookupCoupon(tenantId, code, { channel: "web", branchId, now, timeZone: tenant.timezone });
  return found.ok && found.rule.perCustomerLimit !== null && found.rule.perCustomerLimit >= 1;
}

export type ConversionSettingsPatch = {
  crossSell?: Partial<ConversionSettings["crossSell"]>;
  postPurchase?: Partial<ConversionSettings["postPurchase"]>;
  exitOffer?: Partial<ConversionSettings["exitOffer"]>;
  urgency?: Partial<ConversionSettings["urgency"]>;
};

/** Validates and saves one or more sections. Audited as `conversion.settings_updated`. */
export async function updateConversionSettings(
  tenantId: string, patch: ConversionSettingsPatch, audit?: AuditActorInput,
): Promise<ConversionSettings> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId)).for("update").limit(1);
    const data = ((row?.data as Stored & Record<string, unknown>) ?? {});
    const before = merged(data.conversion);
    const next: ConversionSettings = {
      crossSell: { oftenBoughtTogether: (patch.crossSell?.oftenBoughtTogether ?? before.crossSell.oftenBoughtTogether) === true },
      postPurchase: { ...before.postPurchase, ...(patch.postPurchase ?? {}) },
      exitOffer: { ...before.exitOffer, ...(patch.exitOffer ?? {}) },
      urgency: { ...before.urgency, ...(patch.urgency ?? {}) },
    };

    if (patch.postPurchase) {
      const pp = next.postPurchase;
      if (pp.productId !== null) {
        if (!isUuid(pp.productId)) throw new ConversionSettingsError("unknown product");
        const [p] = await tx.select({ id: products.id }).from(products).where(eq(products.id, pp.productId)).limit(1);
        if (!p) throw new ConversionSettingsError("unknown product");
      }
      if (pp.enabled && pp.productId === null) throw new ConversionSettingsError("choose the product to offer");
      pp.couponCode = await assertWebCoupon(tx, pp.couponCode);
    }
    if (patch.exitOffer) {
      const ex = next.exitOffer;
      ex.messageEn = (ex.messageEn ?? "").trim().slice(0, MESSAGE_MAX);
      ex.messageAr = (ex.messageAr ?? "").trim().slice(0, MESSAGE_MAX);
      ex.couponCode = await assertWebCoupon(tx, ex.couponCode);
      if (ex.enabled && (ex.couponCode === null || !ex.messageEn || !ex.messageAr)) {
        throw new ConversionSettingsError("an exit offer needs a coupon and a message in both languages");
      }
    }
    if (patch.urgency) {
      const u = next.urgency;
      if (u.lowStockThreshold !== null && (!Number.isInteger(u.lowStockThreshold) || u.lowStockThreshold < 1 || u.lowStockThreshold > 1000)) {
        throw new ConversionSettingsError("the low-stock threshold is a whole number from 1 to 1000");
      }
      if (!Number.isInteger(u.recentOrdersWindowHours) || u.recentOrdersWindowHours < 1 || u.recentOrdersWindowHours > 168) {
        throw new ConversionSettingsError("the recent-orders window is 1 to 168 hours");
      }
      u.lowStockShowCount = u.lowStockShowCount === true;
      u.countdown = u.countdown === true;
      u.recentOrders = u.recentOrders === true;
    }

    const nextData = { ...data, conversion: next };
    if (row) await tx.update(tenantSettings).set({ data: nextData }).where(eq(tenantSettings.id, row.id));
    else await tx.insert(tenantSettings).values({ tenantId, data: nextData });

    await recordAuditEvent(
      { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      {
        action: "conversion.settings_updated", entityType: "tenant", entityId: tenantId,
        summary: `Conversion settings updated (${Object.keys(patch).join(", ")})`,
        metadata: { sections: Object.keys(patch), before, after: next, roleKey: audit?.roleKey ?? null },
        actorType: audit?.actorType,
      },
      tx,
    );
    return next;
  });
}
