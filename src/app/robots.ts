import type { MetadataRoute } from "next";
import { headers } from "next/headers";
import { requestOrigin } from "@/lib/seo/urls";
import { robotsFor } from "@/server/seo/sitemap";

/** `/robots.txt` per host (G2): a store points at its sitemap and keeps
 *  checkout, order and account pages out; dashboard and admin hosts are closed. */
export default async function robots(): Promise<MetadataRoute.Robots> {
  const h = await headers();
  return robotsFor(h.get("x-surface"), requestOrigin(h.get("host"), h.get("x-forwarded-proto")));
}
