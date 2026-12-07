import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { trackingSettings } from "./schema";
import { SECRET_KEY_ENV } from "./secret-box";
import {
  getTrackingSettingsView, getStorefrontTrackingConfig, updateTrackingSettings,
  loadRelayCredentials, TrackingSettingsInputError,
} from "./settings";

async function seed(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", vertical: "restaurant", status: "active" }).returning();
  return t.id;
}

const audit = { actorUserId: null, actorType: "user" as const, fingerprint: emptyFingerprint(), roleKey: "owner" };

describe("tracking settings", () => {
  let savedKey: string | undefined;
  beforeEach(() => {
    savedKey = process.env[SECRET_KEY_ENV];
    process.env[SECRET_KEY_ENV] = randomBytes(32).toString("base64");
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env[SECRET_KEY_ENV];
    else process.env[SECRET_KEY_ENV] = savedKey;
  });

  it("is invisible outside its tenant (FORCE RLS), and a row cannot be written for another tenant", async () => {
    const a = await seed("trk-a");
    const b = await seed("trk-b");
    await withTenant(a, (tx) => tx.insert(trackingSettings).values({ tenantId: a, metaPixelId: "123456789012345" }));
    expect(await withTenant(b, (tx) => tx.select().from(trackingSettings))).toHaveLength(0);
    expect(await withTenant(a, (tx) => tx.select().from(trackingSettings))).toHaveLength(1);
    expect(await db.select().from(trackingSettings)).toHaveLength(0);
    await expect(withTenant(b, (tx) => tx.insert(trackingSettings).values({ tenantId: a }))).rejects.toThrow();
  });

  it("stores no Google Tag Manager container id at all (D15)", async () => {
    const { rows } = await db.execute<{ column_name: string }>(sql`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'tracking_settings'`);
    expect(rows.map((r) => r.column_name)).not.toContain("gtm_container_id");
  });

  it("returns an empty view before anything is saved", async () => {
    const a = await seed("trk-empty");
    expect(await getTrackingSettingsView(a)).toEqual({
      metaPixelId: null, hasMetaCapiToken: false, metaTestEventCode: null,
      tiktokPixelId: null, hasTiktokEventsToken: false, snapPixelId: null,
      ga4MeasurementId: null, purchaseTrigger: "placed", canStoreTokens: true,
    });
    expect(await getStorefrontTrackingConfig(a)).toEqual({
      metaPixelId: null, tiktokPixelId: null, snapPixelId: null, ga4MeasurementId: null,
    });
  });

  it("saves ids and tokens; the tokens are encrypted, never read back, and usable only by the relay", async () => {
    const a = await seed("trk-save");
    await updateTrackingSettings(a, {
      metaPixelId: " 123456789012345 ", metaCapiToken: "EAAB-meta-secret", metaTestEventCode: "TEST123",
      tiktokPixelId: "CABCDEFGHIJ1234567890", tiktokEventsToken: "tt-secret",
      snapPixelId: "6abc82ca-4a3a-4391-98ba-0317a8471234", ga4MeasurementId: "G-ABCD1234",
      purchaseTrigger: "completed",
    }, audit);

    const view = await getTrackingSettingsView(a);
    expect(view).toMatchObject({
      metaPixelId: "123456789012345", hasMetaCapiToken: true, hasTiktokEventsToken: true,
      metaTestEventCode: "TEST123", purchaseTrigger: "completed",
    });
    expect(JSON.stringify(view)).not.toContain("secret");

    const [row] = await withTenant(a, (tx) => tx.select().from(trackingSettings));
    expect(row.metaCapiTokenCipher).not.toContain("EAAB-meta-secret");
    expect(row.tiktokEventsTokenCipher).not.toContain("tt-secret");

    expect(await loadRelayCredentials(a)).toMatchObject({
      meta: { pixelId: "123456789012345", accessToken: "EAAB-meta-secret", testEventCode: "TEST123" },
      tiktok: { pixelCode: "CABCDEFGHIJ1234567890", accessToken: "tt-secret" },
      purchaseTrigger: "completed",
    });
  });

  it("keeps a saved token when the field is left blank, and removes it only when asked", async () => {
    const a = await seed("trk-keep");
    await updateTrackingSettings(a, { metaPixelId: "123456789012345", metaCapiToken: "tok-1" }, audit);
    await updateTrackingSettings(a, { metaPixelId: "123456789012345", metaCapiToken: "" }, audit);
    expect((await getTrackingSettingsView(a)).hasMetaCapiToken).toBe(true);
    await updateTrackingSettings(a, { metaPixelId: "123456789012345", removeMetaCapiToken: true }, audit);
    expect((await getTrackingSettingsView(a)).hasMetaCapiToken).toBe(false);
  });

  it("refuses invalid ids with a field path, and saves nothing", async () => {
    const a = await seed("trk-bad");
    const err = await updateTrackingSettings(a, { metaPixelId: "12'); alert(1)//", ga4MeasurementId: "GTM-AB12CD3" }, audit)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrackingSettingsInputError);
    expect((err as TrackingSettingsInputError).issues.map((i) => i.path).sort()).toEqual(["ga4MeasurementId", "metaPixelId"]);
    expect(await withTenant(a, (tx) => tx.select().from(trackingSettings))).toHaveLength(0);
  });

  it("refuses to store a token when the deployment has no secret key", async () => {
    const a = await seed("trk-nokey");
    delete process.env[SECRET_KEY_ENV];
    await expect(updateTrackingSettings(a, { metaPixelId: "123456789012345", metaCapiToken: "tok" }, audit))
      .rejects.toBeInstanceOf(TrackingSettingsInputError);
    expect((await getTrackingSettingsView(a)).canStoreTokens).toBe(false);
  });

  it("audits which fields changed, never their values", async () => {
    const a = await seed("trk-audit");
    await updateTrackingSettings(a, { metaPixelId: "123456789012345", metaCapiToken: "EAAB-meta-secret" }, audit);
    const events = await withTenant(a, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "tracking.settings_updated")));
    expect(events).toHaveLength(1);
    expect(events[0].metadata).toMatchObject({ changed: expect.arrayContaining(["metaPixelId", "metaCapiToken"]) });
    expect(JSON.stringify(events[0])).not.toContain("EAAB-meta-secret");
    expect(JSON.stringify(events[0])).not.toContain("123456789012345");
  });

  it("serves the storefront only valid ids, even if a bad one reached the row", async () => {
    const a = await seed("trk-public");
    await withTenant(a, (tx) => tx.insert(trackingSettings).values({ tenantId: a, metaPixelId: "</script>", ga4MeasurementId: "G-ABCD1234" }));
    expect(await getStorefrontTrackingConfig(a)).toMatchObject({ metaPixelId: null, ga4MeasurementId: "G-ABCD1234" });
  });
});
