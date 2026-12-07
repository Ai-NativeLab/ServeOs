import { NextRequest, NextResponse } from "next/server";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { getConversionSettings, recentOrderNotices } from "@/server/conversion";

/**
 * "Recently ordered" notices (conversion spec §6): real completed orders of
 * this store in its window — product and delivery area only. Empty unless
 * the store turned the popup on.
 */
export async function GET(req: NextRequest) {
  const slug = req.headers.get("x-tenant-slug") ?? new URL(req.url).searchParams.get("slug");
  if (!slug) return NextResponse.json({ error: "slug is required" }, { status: 400 });
  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const { urgency } = await getConversionSettings(tenant.id);
  const notices = urgency.recentOrders ? await recentOrderNotices(tenant.id, urgency.recentOrdersWindowHours) : [];
  return NextResponse.json({ notices }, { headers: { "Cache-Control": "public, max-age=60" } });
}
