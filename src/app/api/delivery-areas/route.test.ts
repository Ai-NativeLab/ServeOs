import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, createDeliveryArea, importDefaultAreas, updateDeliveryArea, listDeliveryAreas } from "@/server/branches/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { GET } from "./route";

const audit = { fingerprint: emptyFingerprint(), actorUserId: null };

describe("GET /api/delivery-areas (G4, #226)", () => {
  it("returns each active area with its governorate, and legacy areas with none", async () => {
    const [t] = await db.insert(tenants).values({ slug: "areas-api", name: "T", country: "EG", status: "active" }).returning();
    await seedDefaultPlans();
    await startTrial(t.id, "pro");
    const branch = await createBranch(t.id, { name: "Main" });
    await createDeliveryArea(t.id, branch.id, { nameEn: "Old zone", nameAr: "منطقة قديمة", deliveryFee: "15", minOrderAmount: "50" }, audit);
    await importDefaultAreas(t.id, branch.id, { codes: ["EG-PTS"], deliveryFee: "20", minOrderAmount: "0", etaMinutes: 30 }, audit);
    const fouad = (await listDeliveryAreas(t.id, branch.id)).find((a) => a.nameEn === "Port Fouad")!;
    await updateDeliveryArea(t.id, fouad.id, { deliveryFee: "35" }, audit);
    const portSaid = (await listDeliveryAreas(t.id, branch.id)).find((a) => a.nameEn === "Port Said")!;
    await updateDeliveryArea(t.id, portSaid.id, { isActive: false }, audit);

    const res = await GET(new NextRequest(`http://localhost/api/delivery-areas?slug=areas-api&branch=${branch.id}`));
    const body = (await res.json()) as Array<{ nameEn: string; deliveryFee: string; governorate: { nameEn: string } | null }>;
    expect(body.map((a) => [a.nameEn, a.deliveryFee, a.governorate?.nameEn ?? null]).sort()).toEqual([
      ["Old zone", "15", null],
      ["Port Fouad", "35", "Port Said"],
    ]);
  });
});
