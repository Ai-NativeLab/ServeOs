import { NextRequest, NextResponse } from "next/server";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { listDeliveryAreas, listGovernorates } from "@/server/branches/service";
import { isUuid } from "@/lib/uuid";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const slug = searchParams.get("slug");
  const branchId = searchParams.get("branch");
  if (!slug || !branchId) return NextResponse.json({ error: "slug and branch are required" }, { status: 400 });
  if (!isUuid(branchId)) return NextResponse.json([]);

  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const [areas, governorates] = await Promise.all([listDeliveryAreas(tenant.id, branchId), listGovernorates(tenant.id)]);
  // G4 (#226): each area carries its governorate so the checkout can ask for
  // the governorate first. Null for areas that have none (every area made
  // before governorates existed) — the checkout lists those under "Other".
  const govById = new Map(governorates.map((g) => [g.id, { id: g.id, nameEn: g.nameEn, nameAr: g.nameAr, sortOrder: g.sortOrder }]));
  return NextResponse.json(
    areas.filter((a) => a.isActive).map((a) => ({
      id: a.id, nameEn: a.nameEn, nameAr: a.nameAr, deliveryFee: a.deliveryFee, minOrderAmount: a.minOrderAmount, etaMinutes: a.etaMinutes,
      governorate: (a.governorateId && govById.get(a.governorateId)) || null,
    })),
  );
}
