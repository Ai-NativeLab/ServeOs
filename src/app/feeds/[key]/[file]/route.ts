import { NextResponse, type NextRequest } from "next/server";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { feedRequestAllowed } from "@/server/feeds/settings";
import { serveFeed, streamFeed } from "@/server/feeds/generate";
import { FEED_CONTENT_TYPES, vendorForFile } from "@/lib/feeds/format";
import { buildTenantUrl } from "@/lib/urls";

/**
 * A store's catalog feed (S8, spec F5–F7): `/feeds/<key>/meta.xml`,
 * `google.xml` or `tiktok.csv` on the store's own host. The store comes from
 * the proxy's `x-tenant-slug` (storefront hosts only). Every refusal is the
 * same bare 404, so a caller learns nothing about which part was wrong.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const notFound = () => new NextResponse("Not found", { status: 404, headers: { "x-robots-tag": "noindex" } });

export async function GET(req: NextRequest, { params }: { params: Promise<{ key: string; file: string }> }) {
  const { key, file } = await params;
  const slug = req.headers.get("x-tenant-slug");
  if (req.headers.get("x-surface") !== "storefront" || !slug) return notFound();
  const vendor = vendorForFile(file);
  if (!vendor) return notFound();
  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return notFound();
  if (!(await feedRequestAllowed(tenant.id, key, vendor))) return notFound();

  const served = await serveFeed(tenant.id, vendor);
  if (!served) {
    // First build is in progress on another request.
    return new NextResponse("Feed is being generated", { status: 503, headers: { "retry-after": "30", "x-robots-tag": "noindex" } });
  }
  const body = streamFeed(tenant.id, vendor, served.generationId, { title: tenant.name, link: buildTenantUrl(tenant.slug) });
  return new NextResponse(body, {
    status: 200,
    headers: {
      "content-type": FEED_CONTENT_TYPES[vendor],
      "x-robots-tag": "noindex",
      // The server-side cache decides freshness (catalog version, one hour);
      // a shared cache in front must not hold a rotated or disabled feed.
      "cache-control": "private, no-store",
    },
  });
}
