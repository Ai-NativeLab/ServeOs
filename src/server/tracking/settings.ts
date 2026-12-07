import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { sanitizePublicTrackingConfig, validTrackingId, type PublicTrackingConfig, type TrackingVendor } from "@/lib/tracking/ids";
import { trackingSettings, type TrackingPurchaseTrigger, type TrackingSettingsRow } from "./schema";
import { hasSecretKey, openSecret, sealSecret } from "./secret-box";

/**
 * Per-tenant tracking configuration. Gated by `tracking:manage` (owner only)
 * at every dashboard entry point; the storefront and the relay read through
 * the two narrow functions below.
 *
 * THE MASKING RULE (fiscal's, unchanged): a saved token is WRITE-ONLY. No
 * function here returns ciphertext or plaintext to a caller that renders it —
 * the dashboard view carries `has…` booleans, the storefront view carries ids
 * only, and the audit metadata names the fields that changed, never a value.
 * `loadRelayCredentials` is the one decrypting reader and is called only by the
 * server-side relay, which hands the token to the vendor and nowhere else.
 */

export class TrackingSettingsInputError extends Error {
  constructor(readonly issues: { path: string; message: string }[]) {
    super(issues.map((i) => `${i.path}: ${i.message}`).join("; "));
    this.name = "TrackingSettingsInputError";
  }
}

export type TrackingSettingsView = {
  metaPixelId: string | null;
  hasMetaCapiToken: boolean;
  metaTestEventCode: string | null;
  tiktokPixelId: string | null;
  hasTiktokEventsToken: boolean;
  snapPixelId: string | null;
  ga4MeasurementId: string | null;
  gtmContainerId: string | null;
  purchaseTrigger: TrackingPurchaseTrigger;
  /** False when the deployment has no `TRACKING_SECRET_KEY`: the form says so. */
  canStoreTokens: boolean;
};

export type TrackingSettingsInput = {
  metaPixelId?: string | null;
  /** Blank or absent keeps the saved token; a value replaces it. */
  metaCapiToken?: string | null;
  removeMetaCapiToken?: boolean;
  metaTestEventCode?: string | null;
  tiktokPixelId?: string | null;
  tiktokEventsToken?: string | null;
  removeTiktokEventsToken?: boolean;
  snapPixelId?: string | null;
  ga4MeasurementId?: string | null;
  gtmContainerId?: string | null;
  purchaseTrigger?: TrackingPurchaseTrigger;
};

export const META_TOKEN_FIELD = "meta_capi_token";
export const TIKTOK_TOKEN_FIELD = "tiktok_events_token";

async function readRow(tenantId: string): Promise<TrackingSettingsRow | null> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(trackingSettings).where(eq(trackingSettings.tenantId, tenantId)).limit(1));
  return row ?? null;
}

export async function getTrackingSettingsView(tenantId: string): Promise<TrackingSettingsView> {
  const row = await readRow(tenantId);
  return {
    metaPixelId: row?.metaPixelId ?? null,
    hasMetaCapiToken: !!row?.metaCapiTokenCipher,
    metaTestEventCode: row?.metaTestEventCode ?? null,
    tiktokPixelId: row?.tiktokPixelId ?? null,
    hasTiktokEventsToken: !!row?.tiktokEventsTokenCipher,
    snapPixelId: row?.snapPixelId ?? null,
    ga4MeasurementId: row?.ga4MeasurementId ?? null,
    gtmContainerId: row?.gtmContainerId ?? null,
    purchaseTrigger: row?.purchaseTrigger ?? "placed",
    canStoreTokens: hasSecretKey(),
  };
}

/** What the storefront may load: ids only, each re-validated. */
export async function getStorefrontTrackingConfig(tenantId: string): Promise<PublicTrackingConfig> {
  const row = await readRow(tenantId);
  return sanitizePublicTrackingConfig({
    metaPixelId: row?.metaPixelId ?? null,
    tiktokPixelId: row?.tiktokPixelId ?? null,
    snapPixelId: row?.snapPixelId ?? null,
    ga4MeasurementId: row?.ga4MeasurementId ?? null,
    gtmContainerId: row?.gtmContainerId ?? null,
  });
}

export type RelayCredentials = {
  meta: { pixelId: string; accessToken: string; testEventCode: string | null } | null;
  tiktok: { pixelCode: string; accessToken: string } | null;
  purchaseTrigger: TrackingPurchaseTrigger;
};

/**
 * The relay's view: the decrypted tokens for each vendor that has both a valid
 * id and a token. Throws `SecretKeyMissingError` when a token exists but the
 * deployment cannot decrypt it — the relay records that, without the token.
 */
export async function loadRelayCredentials(tenantId: string): Promise<RelayCredentials> {
  const row = await readRow(tenantId);
  if (!row) return { meta: null, tiktok: null, purchaseTrigger: "placed" };
  const meta = row.metaCapiTokenCipher && validTrackingId("meta", row.metaPixelId)
    ? {
      pixelId: row.metaPixelId!,
      accessToken: openSecret(row.metaCapiTokenCipher, tenantId, META_TOKEN_FIELD),
      testEventCode: row.metaTestEventCode,
    }
    : null;
  const tiktok = row.tiktokEventsTokenCipher && validTrackingId("tiktok", row.tiktokPixelId)
    ? { pixelCode: row.tiktokPixelId!, accessToken: openSecret(row.tiktokEventsTokenCipher, tenantId, TIKTOK_TOKEN_FIELD) }
    : null;
  return { meta, tiktok, purchaseTrigger: row.purchaseTrigger };
}

/** Which relays a tenant has configured, without decrypting anything. */
export async function configuredRelays(tenantId: string): Promise<{ meta: boolean; tiktok: boolean; purchaseTrigger: TrackingPurchaseTrigger }> {
  const row = await readRow(tenantId);
  return {
    meta: !!row?.metaCapiTokenCipher && validTrackingId("meta", row.metaPixelId),
    tiktok: !!row?.tiktokEventsTokenCipher && validTrackingId("tiktok", row.tiktokPixelId),
    purchaseTrigger: row?.purchaseTrigger ?? "placed",
  };
}

const ID_FIELDS: { key: keyof TrackingSettingsInput & keyof TrackingSettingsRow; vendor: TrackingVendor; label: string }[] = [
  { key: "metaPixelId", vendor: "meta", label: "a Meta pixel id is 10–20 digits" },
  { key: "tiktokPixelId", vendor: "tiktok", label: "a TikTok pixel code is 15–30 capital letters and digits" },
  { key: "snapPixelId", vendor: "snap", label: "a Snap pixel id looks like 6abc82ca-4a3a-4391-98ba-0317a8471234" },
  { key: "ga4MeasurementId", vendor: "ga4", label: "a GA4 measurement id looks like G-XXXXXXX" },
  { key: "gtmContainerId", vendor: "gtm", label: "a Tag Manager container id looks like GTM-XXXXXXX" },
];

const blankToNull = (v: string | null | undefined) => {
  const t = typeof v === "string" ? v.trim() : "";
  return t === "" ? null : t;
};

export async function updateTrackingSettings(tenantId: string, input: TrackingSettingsInput, audit?: AuditActorInput): Promise<void> {
  const issues: { path: string; message: string }[] = [];
  const ids: Partial<Record<(typeof ID_FIELDS)[number]["key"], string | null>> = {};
  for (const f of ID_FIELDS) {
    const raw = input[f.key];
    const v = blankToNull(typeof raw === "string" ? raw : null);
    // The upper-case vendors accept a pasted lower-case id; Snap is hex either way.
    const normalized = v && f.vendor !== "meta" && f.vendor !== "snap" ? v.toUpperCase() : v;
    if (normalized !== null && !validTrackingId(f.vendor, normalized)) issues.push({ path: f.key, message: f.label });
    ids[f.key] = normalized;
  }
  const testCode = blankToNull(input.metaTestEventCode);
  if (testCode !== null && !/^[A-Za-z0-9]{1,40}$/.test(testCode)) {
    issues.push({ path: "metaTestEventCode", message: "a test event code is letters and digits only" });
  }
  const metaToken = blankToNull(input.metaCapiToken);
  const tiktokToken = blankToNull(input.tiktokEventsToken);
  for (const [path, token] of [["metaCapiToken", metaToken], ["tiktokEventsToken", tiktokToken]] as const) {
    if (token === null) continue;
    if (token.length > 1024 || /\s/.test(token)) issues.push({ path, message: "an access token is one line of up to 1024 characters" });
    else if (!hasSecretKey()) issues.push({ path, message: "this server has no TRACKING_SECRET_KEY, so tokens cannot be stored yet" });
  }
  const trigger: TrackingPurchaseTrigger = input.purchaseTrigger === "completed" ? "completed" : "placed";
  if (issues.length > 0) throw new TrackingSettingsInputError(issues);

  await withTenant(tenantId, async (tx) => {
    const [before] = await tx.select().from(trackingSettings).where(eq(trackingSettings.tenantId, tenantId)).limit(1);
    const next = {
      metaPixelId: ids.metaPixelId ?? null,
      tiktokPixelId: ids.tiktokPixelId ?? null,
      snapPixelId: ids.snapPixelId ?? null,
      ga4MeasurementId: ids.ga4MeasurementId ?? null,
      gtmContainerId: ids.gtmContainerId ?? null,
      metaTestEventCode: testCode,
      purchaseTrigger: trigger,
      metaCapiTokenCipher: input.removeMetaCapiToken
        ? null
        : metaToken !== null ? sealSecret(metaToken, tenantId, META_TOKEN_FIELD) : (before?.metaCapiTokenCipher ?? null),
      tiktokEventsTokenCipher: input.removeTiktokEventsToken
        ? null
        : tiktokToken !== null ? sealSecret(tiktokToken, tenantId, TIKTOK_TOKEN_FIELD) : (before?.tiktokEventsTokenCipher ?? null),
    };

    const changed: string[] = [];
    for (const k of ["metaPixelId", "tiktokPixelId", "snapPixelId", "ga4MeasurementId", "gtmContainerId", "metaTestEventCode", "purchaseTrigger"] as const) {
      if ((before?.[k] ?? (k === "purchaseTrigger" ? "placed" : null)) !== next[k]) changed.push(k);
    }
    if (metaToken !== null || (input.removeMetaCapiToken && before?.metaCapiTokenCipher)) changed.push("metaCapiToken");
    if (tiktokToken !== null || (input.removeTiktokEventsToken && before?.tiktokEventsTokenCipher)) changed.push("tiktokEventsToken");

    if (before) {
      await tx.update(trackingSettings).set({ ...next, updatedAt: new Date() }).where(eq(trackingSettings.id, before.id));
    } else {
      await tx.insert(trackingSettings).values({ tenantId, ...next });
    }
    await recordAuditEvent(
      { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      {
        action: "tracking.settings_updated", entityType: "settings", entityId: "tracking",
        summary: changed.length ? `Tracking settings changed: ${changed.join(", ")}` : "Tracking settings saved unchanged",
        // Field NAMES only. A pixel id is not secret, but the rule is easier to
        // keep honest as "no value ever lands here" than per field.
        metadata: { changed, roleKey: audit?.roleKey ?? null },
        actorType: audit?.actorType,
      },
      tx,
    );
  });
}
