import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { EGYPT_GOVERNORATES, SAUDI_REGIONS } from "@/server/checkout-config/default-areas";
import {
  createBranch, createDeliveryArea, updateDeliveryArea, listDeliveryAreas,
  listGovernorates, importDefaultAreas, createGovernorate,
} from "./service";
import { DeliveryAreaInputError } from "./errors";
import { deliveryGovernorates } from "./schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";

const audit = { fingerprint: emptyFingerprint(), actorUserId: null };

async function setup(slug: string, country = "EG") {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  return { t, branch };
}

describe("default area lists", () => {
  it("has Egypt's 27 governorates and Saudi Arabia's 13 regions, every name in both languages", () => {
    expect(EGYPT_GOVERNORATES).toHaveLength(27);
    expect(SAUDI_REGIONS).toHaveLength(13);
    for (const g of [...EGYPT_GOVERNORATES, ...SAUDI_REGIONS]) {
      expect(g.areas.length).toBeGreaterThan(0);
      for (const n of [g, ...g.areas]) {
        expect(n.en).toMatch(/^[A-Za-z0-9 '.-]+$/);
        expect(n.ar).toMatch(/[؀-ۿ]/);
      }
    }
    expect(new Set(EGYPT_GOVERNORATES.map((g) => g.code)).size).toBe(27);
  });
});

describe("delivery_governorates RLS", () => {
  it("is invisible outside its tenant and fails closed without one", async () => {
    const { t: a } = await setup("gov-a");
    const { t: b } = await setup("gov-b");
    await withTenant(a.id, (tx) => tx.insert(deliveryGovernorates).values({ tenantId: a.id, nameEn: "Cairo", nameAr: "القاهرة" }));
    expect(await withTenant(b.id, (tx) => tx.select().from(deliveryGovernorates))).toHaveLength(0);
    expect(await db.select().from(deliveryGovernorates)).toHaveLength(0);
    expect(await listGovernorates(a.id)).toHaveLength(1);
  });
});

describe("importing the default areas", () => {
  it("creates the governorates and their areas in the branch at the given fee, once, audited", async () => {
    const { t, branch } = await setup("gov-import");
    const first = await importDefaultAreas(t.id, branch.id, { codes: ["EG-C", "EG-GZ"], deliveryFee: "30", minOrderAmount: "100", etaMinutes: 45 }, audit);
    const cairo = EGYPT_GOVERNORATES.find((g) => g.code === "EG-C")!;
    const giza = EGYPT_GOVERNORATES.find((g) => g.code === "EG-GZ")!;
    expect(first).toEqual({ governorates: 2, areasCreated: cairo.areas.length + giza.areas.length, areasSkipped: 0, areasMatched: [] });
    const areas = await listDeliveryAreas(t.id, branch.id);
    expect(areas.every((a) => a.deliveryFee === "30" && a.minOrderAmount === "100" && a.etaMinutes === 45 && a.isActive)).toBe(true);
    const govs = await listGovernorates(t.id);
    expect(govs.map((g) => g.code).sort()).toEqual(["EG-C", "EG-GZ"]);
    const maadi = areas.find((a) => a.nameEn === "Maadi")!;
    expect(maadi.governorateId).toBe(govs.find((g) => g.code === "EG-C")!.id);

    // Importing again adds nothing and re-uses the governorate.
    const again = await importDefaultAreas(t.id, branch.id, { codes: ["EG-C"], deliveryFee: "50", minOrderAmount: "0", etaMinutes: null }, audit);
    expect(again).toEqual({ governorates: 1, areasCreated: 0, areasSkipped: cairo.areas.length, areasMatched: [] });
    expect(await listGovernorates(t.id)).toHaveLength(2);

    const rows = await withTenant(t.id, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.tenantId, t.id)));
    expect(rows.filter((r) => r.action === "branch.delivery_areas.imported")).toHaveLength(2);
  });

  it("attaches an existing ungrouped area of the same name to the governorate instead of adding a second one", async () => {
    const { t, branch } = await setup("gov-match");
    const own = await createDeliveryArea(t.id, branch.id, { nameEn: "  maadi ", nameAr: "المعادي", deliveryFee: "20", minOrderAmount: "75", etaMinutes: 25 }, audit);
    const cairo = EGYPT_GOVERNORATES.find((g) => g.code === "EG-C")!;

    const result = await importDefaultAreas(t.id, branch.id, { codes: ["EG-C"], deliveryFee: "30", minOrderAmount: "100", etaMinutes: 45 }, audit);

    expect(result).toEqual({ governorates: 1, areasCreated: cairo.areas.length - 1, areasSkipped: 0, areasMatched: [{ id: own.id, nameEn: "  maadi " }] });
    const areas = await listDeliveryAreas(t.id, branch.id);
    const maadis = areas.filter((a) => a.nameEn.trim().toLowerCase() === "maadi");
    expect(maadis).toHaveLength(1);
    const cairoId = (await listGovernorates(t.id))[0].id;
    expect(maadis[0]).toMatchObject({ id: own.id, governorateId: cairoId, deliveryFee: "20", minOrderAmount: "75", etaMinutes: 25 });
  });

  it("survives two imports of the same governorate at once: one creates, the other skips", async () => {
    const { t, branch } = await setup("gov-race");
    const cairo = EGYPT_GOVERNORATES.find((g) => g.code === "EG-C")!;
    const input = { codes: ["EG-C"], deliveryFee: "30", minOrderAmount: "0", etaMinutes: null };
    const results = await Promise.all([importDefaultAreas(t.id, branch.id, input, audit), importDefaultAreas(t.id, branch.id, input, audit)]);
    expect(results.map((r) => r.areasCreated).sort((a, b) => a - b)).toEqual([0, cairo.areas.length]);
    expect(await listGovernorates(t.id)).toHaveLength(1);
    expect(await listDeliveryAreas(t.id, branch.id)).toHaveLength(cairo.areas.length);
  });

  it("refuses a code that is not in the store's country list", async () => {
    const { t, branch } = await setup("gov-wrong", "SA");
    await expect(importDefaultAreas(t.id, branch.id, { codes: ["EG-C"], deliveryFee: "0", minOrderAmount: "0", etaMinutes: null }, audit))
      .rejects.toBeInstanceOf(DeliveryAreaInputError);
    expect(await listGovernorates(t.id)).toHaveLength(0);
  });

  it("refuses a negative or malformed fee", async () => {
    const { t, branch } = await setup("gov-fee");
    await expect(importDefaultAreas(t.id, branch.id, { codes: ["EG-C"], deliveryFee: "-1", minOrderAmount: "0", etaMinutes: null }, audit))
      .rejects.toBeInstanceOf(DeliveryAreaInputError);
  });
});

describe("existing areas", () => {
  it("keep their fee, minimum and id, and can be moved into a governorate", async () => {
    const { t, branch } = await setup("gov-existing");
    const area = await createDeliveryArea(t.id, branch.id, { nameEn: "Zone A", nameAr: "منطقة أ", deliveryFee: "25", minOrderAmount: "150", etaMinutes: 40 }, audit);
    expect(area.governorateId).toBeNull();
    const gov = await createGovernorate(t.id, { nameEn: "Cairo", nameAr: "القاهرة" }, audit);
    const moved = await updateDeliveryArea(t.id, area.id, { governorateId: gov.id }, audit);
    expect(moved).toMatchObject({ id: area.id, deliveryFee: "25", minOrderAmount: "150", governorateId: gov.id });
  });

  it("refuses an ETA over a day (1440 minutes) on edit, as the import does", async () => {
    const { t, branch } = await setup("gov-eta");
    const area = await createDeliveryArea(t.id, branch.id, { nameEn: "Z", nameAr: "ز", deliveryFee: "0", minOrderAmount: "0", etaMinutes: 30 }, audit);
    await expect(updateDeliveryArea(t.id, area.id, { etaMinutes: 1441 }, audit)).rejects.toBeInstanceOf(DeliveryAreaInputError);
    await expect(updateDeliveryArea(t.id, area.id, { etaMinutes: -5 }, audit)).rejects.toBeInstanceOf(DeliveryAreaInputError);
    expect(await updateDeliveryArea(t.id, area.id, { etaMinutes: 1440 }, audit)).toMatchObject({ etaMinutes: 1440 });
  });

  it("cannot be put in another store's governorate", async () => {
    const { t, branch } = await setup("gov-mine");
    const { t: other } = await setup("gov-theirs");
    const theirs = await createGovernorate(other.id, { nameEn: "Giza", nameAr: "الجيزة" }, audit);
    const area = await createDeliveryArea(t.id, branch.id, { nameEn: "Z", nameAr: "ز", deliveryFee: "0", minOrderAmount: "0" }, audit);
    await expect(updateDeliveryArea(t.id, area.id, { governorateId: theirs.id }, audit)).rejects.toBeInstanceOf(DeliveryAreaInputError);
  });
});
