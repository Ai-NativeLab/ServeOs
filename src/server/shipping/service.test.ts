import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import type { VerticalId } from "@/server/verticals";
import { shippingZones } from "./schema";
import {
  createShippingZone, updateShippingZone, deleteShippingZone,
  listShippingZones, listActiveShippingZones,
} from "./service";
import {
  ShippingNotAvailableError, InvalidShippingZoneError, ShippingAreaOverlapError, ShippingZoneNotFoundError,
} from "./errors";

async function tenant(slug: string, vertical: VerticalId = "online_store") {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", vertical }).returning();
  return t.id;
}

const cairo = {
  nameEn: "Cairo & Giza", nameAr: "القاهرة والجيزة", areas: ["Cairo", "Giza"],
  fee: "50", freeShippingThreshold: "1000", etaMinDays: 1, etaMaxDays: 3,
};

const auditActions = (tenantId: string) =>
  withTenant(tenantId, (tx) => tx.select({ action: auditEvents.action }).from(auditEvents)
    .where(eq(auditEvents.tenantId, tenantId))).then((rows) => rows.map((r) => r.action));

describe("shipping zones", () => {
  it("creates, lists, updates and deletes a zone, auditing each change", async () => {
    const t = await tenant("ship-crud");
    const z = await createShippingZone(t, cairo);
    expect(z).toMatchObject({ nameEn: "Cairo & Giza", areas: ["Cairo", "Giza"], fee: "50.00", freeShippingThreshold: "1000.00", etaMinDays: 1, etaMaxDays: 3, isActive: true });

    await updateShippingZone(t, z.id, { fee: "60", areas: ["Cairo", "Giza", "Qalyubia"] });
    const [after] = await listShippingZones(t);
    expect(after).toMatchObject({ fee: "60.00", areas: ["Cairo", "Giza", "Qalyubia"] });

    await deleteShippingZone(t, z.id);
    expect(await listShippingZones(t)).toHaveLength(0);
    expect(await auditActions(t)).toEqual(expect.arrayContaining([
      "shipping.zone.created", "shipping.zone.updated", "shipping.zone.deleted",
    ]));
  });

  it("trims names and areas, drops blank and duplicate areas", async () => {
    const t = await tenant("ship-trim");
    const z = await createShippingZone(t, { ...cairo, nameEn: "  Cairo  ", areas: [" Cairo ", "", "cairo", "Giza  "] });
    expect(z.nameEn).toBe("Cairo");
    expect(z.areas).toEqual(["Cairo", "Giza"]);
  });

  it.each([
    ["no areas", { areas: [" "] }],
    ["no English name", { nameEn: " " }],
    ["no Arabic name", { nameAr: "" }],
    ["a negative fee", { fee: "-1" }],
    ["a fee that is not a number", { fee: "abc" }],
    ["a negative threshold", { freeShippingThreshold: "-5" }],
    ["a minimum above the maximum", { etaMinDays: 5, etaMaxDays: 2 }],
    ["zero days", { etaMinDays: 0, etaMaxDays: 2 }],
    ["fractional days", { etaMinDays: 1.5, etaMaxDays: 2 }],
    ["more than 60 days", { etaMinDays: 1, etaMaxDays: 61 }],
  ])("refuses %s", async (_label, patch) => {
    const t = await tenant(`ship-bad-${Math.random().toString(36).slice(2, 8)}`);
    await expect(createShippingZone(t, { ...cairo, ...patch })).rejects.toBeInstanceOf(InvalidShippingZoneError);
  });

  it("treats an empty threshold as never free", async () => {
    const t = await tenant("ship-nothreshold");
    const z = await createShippingZone(t, { ...cairo, freeShippingThreshold: "" });
    expect(z.freeShippingThreshold).toBeNull();
  });

  it("refuses an area another active zone already covers, whatever its spelling", async () => {
    const t = await tenant("ship-overlap");
    await createShippingZone(t, cairo);
    await expect(createShippingZone(t, { ...cairo, nameEn: "Delta", areas: ["Alexandria", "  CAIRO "] }))
      .rejects.toMatchObject({ name: "ShippingAreaOverlapError", area: "CAIRO" });
    const delta = await createShippingZone(t, { ...cairo, nameEn: "Delta", areas: ["Alexandria"] });
    await expect(updateShippingZone(t, delta.id, { areas: ["Alexandria", "Giza"] })).rejects.toBeInstanceOf(ShippingAreaOverlapError);
  });

  it("refuses an Arabic area spelt with another letter variant or diacritics", async () => {
    const t = await tenant("ship-overlap-ar");
    await createShippingZone(t, { ...cairo, areas: ["الجيزة", "القاهرة"] });
    await expect(createShippingZone(t, { ...cairo, nameEn: "Giza again", areas: ["الجيزه"] }))
      .rejects.toMatchObject({ name: "ShippingAreaOverlapError", area: "الجيزه" });
    await expect(createShippingZone(t, { ...cairo, nameEn: "Cairo again", areas: ["القَاهِرَة"] }))
      .rejects.toBeInstanceOf(ShippingAreaOverlapError);
    // A different language is still a different name until the governorate registry lands.
    await expect(createShippingZone(t, { ...cairo, nameEn: "Giza EN", areas: ["Giza"] })).resolves.toBeDefined();
  });

  it("lets only one of two concurrent saves claim the same area", async () => {
    for (let round = 0; round < 5; round++) {
      const t = await tenant(`ship-race-${round}`);
      const results = await Promise.allSettled([
        createShippingZone(t, { ...cairo, nameEn: "A", areas: ["Cairo"] }),
        createShippingZone(t, { ...cairo, nameEn: "B", areas: ["cairo", "Giza"] }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(ShippingAreaOverlapError);
      expect(await listActiveShippingZones(t)).toHaveLength(1);
    }
  });

  it("lets an inactive zone hold an area again, but not be reactivated while it clashes", async () => {
    const t = await tenant("ship-inactive");
    const old = await createShippingZone(t, cairo);
    await updateShippingZone(t, old.id, { isActive: false });
    await createShippingZone(t, { ...cairo, nameEn: "Cairo (new)" });
    expect((await listActiveShippingZones(t)).map((z) => z.nameEn)).toEqual(["Cairo (new)"]);
    await expect(updateShippingZone(t, old.id, { isActive: true })).rejects.toBeInstanceOf(ShippingAreaOverlapError);
  });

  it("is refused for a vertical without the shipping capability", async () => {
    const t = await tenant("ship-restaurant", "restaurant");
    await expect(createShippingZone(t, cairo)).rejects.toBeInstanceOf(ShippingNotAvailableError);
    expect(await listActiveShippingZones(t)).toEqual([]);
  });

  it("is available to retail and pharmacy as well as online stores", async () => {
    for (const v of ["retail", "pharmacy"] as const) {
      const t = await tenant(`ship-${v}`, v);
      await expect(createShippingZone(t, cairo)).resolves.toMatchObject({ nameEn: "Cairo & Giza" });
    }
  });

  it("reports an unknown zone, including another tenant's", async () => {
    const a = await tenant("ship-own-a");
    const b = await tenant("ship-own-b");
    const z = await createShippingZone(a, cairo);
    await expect(updateShippingZone(b, z.id, { fee: "1" })).rejects.toBeInstanceOf(ShippingZoneNotFoundError);
    await expect(deleteShippingZone(b, z.id)).rejects.toBeInstanceOf(ShippingZoneNotFoundError);
    expect((await listShippingZones(a))[0].fee).toBe("50.00");
  });
});

describe("shipping_zones row-level security", () => {
  it("is invisible outside its tenant, and a row cannot be written for another tenant", async () => {
    const a = await tenant("ship-rls-a");
    const b = await tenant("ship-rls-b");
    await createShippingZone(a, cairo);
    expect(await withTenant(b, (tx) => tx.select().from(shippingZones))).toHaveLength(0);
    expect(await withTenant(a, (tx) => tx.select().from(shippingZones))).toHaveLength(1);
    expect(await db.select().from(shippingZones)).toHaveLength(0);
    await expect(withTenant(b, (tx) => tx.insert(shippingZones).values({
      tenantId: a, nameEn: "x", nameAr: "x", areas: ["x"], etaMinDays: 1, etaMaxDays: 2,
    }))).rejects.toThrow();
    expect(await withTenant(a, (tx) => tx.select().from(shippingZones)
      .where(and(eq(shippingZones.tenantId, a), eq(shippingZones.nameEn, "x"))))).toHaveLength(0);
  });
});
