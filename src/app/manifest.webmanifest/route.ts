import { headers } from "next/headers";
import { getTenantBySlug } from "@/server/tenancy";
import { buildManifest } from "@/server/tenancy/manifest";
import { getRequestPublishedTheme } from "@/server/themes/storefront";

export async function GET() {
  const slug = (await headers()).get("x-tenant-slug");
  const tenant = slug ? await getTenantBySlug(slug) : null;
  // A published theme owns the store colour (#196); without one, the profile colour as before.
  const published = tenant ? await getRequestPublishedTheme(tenant.id) : null;
  const manifest = tenant
    ? buildManifest({ name: tenant.name, primaryColor: published?.tokens.primary ?? tenant.primaryColor, slug: tenant.slug, logoUrl: tenant.logoUrl })
    : buildManifest({ name: "ServeOS", primaryColor: "#0F172A", slug: "serveos" });

  return new Response(JSON.stringify(manifest), {
    headers: { "Content-Type": "application/manifest+json" },
  });
}
